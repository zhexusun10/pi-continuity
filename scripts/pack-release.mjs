import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Only the standalone extension is a release target. Never publish or tag here.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "dist");
const npmCli = process.env.npm_execpath;
if (!npmCli) throw Error("Run with npm run pack:release");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
const runtime = ["extensions/index.ts", "lib/continuity.ts", "lib/retry-delay.ts", "lib/usage-reset.ts", "lib/usage-monitor.ts"];
const allowed = [
  ...runtime, "package.json", "LICENSE", "CHANGELOG.md", "README.md", "CONTRIBUTING.md",
  "docs/README.zh-CN.md", "docs/design.md", "docs/evidence.md", "docs/assets.md", "docs/releasing.md",
];

function npm(cwd, ...args) {
  execFileSync(process.execPath, [npmCli, ...args, "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd, stdio: "inherit", env: { ...process.env, npm_config_loglevel: "error" },
  });
}

assert.equal(pkg.name, "pi-continuity");
assert.ok(!pkg.private);
assert.equal(lock.version, pkg.version);
assert.ok(readFileSync(join(root, "CHANGELOG.md"), "utf8").includes("## [" + pkg.version + "]"));
assert.deepEqual(pkg.dependencies ?? {}, {});
assert.deepEqual(pkg.optionalDependencies ?? {}, {});
assert.deepEqual(pkg.pi.extensions, ["./extensions/index.ts"]);
assert.deepEqual(pkg.peerDependencies, { "@earendil-works/pi-coding-agent": "*", "@earendil-works/pi-ai": "*" });

mkdirSync(output, { recursive: true });
const work = mkdtempSync(join(output, ".build-"));
try {
  const filename = pkg.name + "-" + pkg.version + ".tgz";
  const tarball = join(work, filename);
  npm(root, "pack", "--pack-destination", work);

  // Check every archive entry, including any accidental node_modules files.
  const entries = execFileSync(process.platform === "win32" ? "tar.exe" : "tar", ["-tzf", filename], {
    cwd: work, encoding: "utf8",
  }).trim().split(/\r?\n/);
  assert.deepEqual(entries.sort(), allowed.map((file) => "package/" + file).sort());

  const prefix = join(work, "install");
  mkdirSync(prefix);
  npm(prefix, "install", "--prefix", prefix, "--offline", "--no-save", "--legacy-peer-deps", tarball);
  const installed = join(prefix, "node_modules", pkg.name);
  for (const file of runtime) assert.ok(readFileSync(join(installed, file)).equals(readFileSync(join(root, file))), file);
  execFileSync(process.execPath, [join(root, "scripts/verify-install.mjs"), installed], { cwd: root, stdio: "inherit" });

  const hash = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  const checksum = hash + "  " + filename + "\n";
  renameSync(tarball, join(output, filename));
  writeFileSync(join(output, "SHA256SUMS"), checksum);
  console.log("Verified artifact in dist/:\n" + checksum);
} finally {
  rmSync(work, { recursive: true, force: true });
}
