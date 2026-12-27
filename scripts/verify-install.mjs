import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";

// Uses an isolated config, never submits a model prompt, and works before npm publication.
const requestedSource = process.argv[2] ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = process.argv.includes("--bundle");
const packageRoot = resolve(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "..");
const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
const cli = resolve(packageRoot, typeof manifest.bin === "string" ? manifest.bin : manifest.bin.pi);
const root = mkdtempSync(join(tmpdir(), "pi-continuity-install-"));
function unpack(tarball) {
  const extracted = spawnSync(process.platform === "win32" ? "tar.exe" : "tar", ["-xzf", basename(tarball), "-C", root], {
    cwd: dirname(tarball), encoding: "utf8",
  });
  if (extracted.status !== 0) throw Error(extracted.stderr || extracted.stdout || String(extracted.error));
  return join(root, "package");
}
const env = {
  ...process.env, PI_CODING_AGENT_DIR: join(root, "agent"), PI_PACKAGE_DIR: packageRoot,
  PI_OFFLINE: "1", npm_config_ignore_scripts: "true",
};
// The RPC process loads third-party code in the bundle. Never inherit provider
// keys, user settings, or npm credentials from a developer or CI environment.
const rpcEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(systemroot|comspec|path|pathext|windir|tmp|temp|systemdrive)$/i.test(key))),
  HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR, PI_PACKAGE_DIR: packageRoot, PI_OFFLINE: "1",
};
let child;
try {
  const source = requestedSource.toLowerCase().endsWith(".tgz") ? unpack(resolve(requestedSource)) : requestedSource;
  const sourceCandidates = [source, ...(isAbsolute(source) ? [relative(root, source)] : [])];
  for (const args of [["install", source], ["list"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { env, cwd: root, encoding: "utf8", timeout: 90_000 });
    if (result.status !== 0) throw Error(result.stderr || result.stdout || String(result.error));
    if (args[0] === "list" && !sourceCandidates.some((candidate) => result.stdout.includes(candidate))) throw Error("Installed source is absent from pi list.");
  }
  child = spawn(process.execPath, [
    cli, "--mode", "rpc", "--no-session", "--offline", "--no-approve",
    "--continuity-usage-poll-hours=0.5", "--continuity-usage-poll-minutes=2.5", "--continuity-tool-tail=false",
  ], { env: rpcEnv, cwd: root });
  let buffer = "", errors = "";
  child.stderr.on("data", (data) => { errors += data; });
  await new Promise((resolveResult, reject) => {
    const timer = setTimeout(() => reject(Error("RPC load timed out: " + errors)), 30_000);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", () => { clearTimeout(timer); reject(Error("RPC closed before command response: " + errors)); });
    child.stdout.on("data", (data) => {
      buffer += data;
      while (buffer.includes("\n")) {
        const i = buffer.indexOf("\n"), line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        let result;
        try { result = JSON.parse(line); } catch { continue; }
        if (result.type === "response" && result.command === "get_commands") {
          clearTimeout(timer);
          const names = result.data?.commands?.map((command) => command.name) ?? [];
          const count = (name) => names.filter((candidate) => candidate === name).length;
          if (!result.success || count("pi-continuity") !== 1 || count("usage") !== Number(bundle) ||
            (bundle && count("fast") !== 1)) {
            reject(Error(`Unexpected commands for ${bundle ? "bundle" : "standalone"}: ${names.join(", ")}. ${errors}`));
          } else resolveResult();
        }
      }
    });
    child.stdin.write(JSON.stringify({ type: "get_commands", id: "verify-continuity" }) + "\n");
  });
  console.log(`PASS: ${requestedSource} installs and loads /pi-continuity${bundle ? ", /usage, /fast" : " alone"} in offline RPC mode (Pi ${manifest.version}).`);
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, "close");
    child.kill();
    await closed;
  }
  rmSync(root, { recursive: true, force: true });
}
