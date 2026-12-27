import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Build both archives from the same source tree. Never publish, tag, or use a
// previously published copy of pi-continuity to assemble the bundle.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDir = join(root, "packages/bundle");
const output = join(root, "dist");
const npmCli = process.env.npm_execpath;
if (!npmCli) throw Error("Run with npm run pack:release");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const core = json(join(root, "package.json"));
const bundle = json(join(bundleDir, "package.json"));
const lock = json(join(bundleDir, "package-lock.json"));
const runtime = ["extensions/index.ts", "lib/continuity.ts", "lib/retry-delay.ts", "lib/usage-reset.ts", "lib/usage-monitor.ts"];
const shared = [...runtime, "LICENSE", "CHANGELOG.md"];
const notices = readFileSync(join(bundleDir, "THIRD_PARTY_NOTICES.md"), "utf8");

function npm(cwd, ...args) {
  execFileSync(process.execPath, [npmCli, ...args, "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd, stdio: "inherit", env: { ...process.env, npm_config_loglevel: "error" },
  });
}

assert.equal(core.name, "pi-continuity");
assert.equal(bundle.name, "pi-continuity-bundle");
assert.equal(core.version, bundle.version, "Both editions must have the same version");
assert.equal(json(join(root, "package-lock.json")).version, core.version);
assert.equal(lock.version, bundle.version);
assert.ok(readFileSync(join(root, "CHANGELOG.md"), "utf8").includes("## [" + core.version + "]"));
assert.deepEqual(core.dependencies ?? {}, {});
assert.deepEqual(bundle.bundleDependencies, ["@narumitw/pi-usage"]);
assert.deepEqual(Object.keys(bundle.dependencies), bundle.bundleDependencies);
for (const pkg of [core, bundle]) {
  assert.ok(!pkg.private);
  assert.ok(Object.values(pkg.peerDependencies).every((range) => range === "*"));
}

mkdirSync(output, { recursive: true });
const work = mkdtempSync(join(output, ".build-"));

function packAndVerify(cwd, pkg) {
  const combined = pkg === bundle;
  const filename = pkg.name + "-" + pkg.version + ".tgz";
  const tarball = join(work, filename);
  npm(cwd, "pack", "--pack-destination", work);

  // Inspect the archive itself: an npm install alone could fill missing files
  // from the local cache and hide an incorrectly bundled dependency.
  const entries = execFileSync(process.platform === "win32" ? "tar.exe" : "tar", ["-tzf", filename], {
    cwd: work, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  }).trim().split(/\r?\n/).map((entry) => entry.replace(/^package\//, ""));
  const allowed = [...shared, "README.md", "package.json", ...(combined ? ["THIRD_PARTY_NOTICES.md"] :
    ["CONTRIBUTING.md", "docs/README.zh-CN.md", "docs/design.md", "docs/evidence.md", "docs/assets.md", "docs/releasing.md"])];
  assert.deepEqual(entries.filter((path) => !path.startsWith("node_modules/")).sort(), allowed.sort());
  const deps = combined ? Object.keys(lock.packages).filter(Boolean) : [];
  for (const path of entries) {
    assert.doesNotMatch(path, /(^|\/)(?:\.\.|\.env(?:\..*)?|\.npmrc|auth\.json|settings\.json|[^/]+\.(?:pem|key|jsonl))($|\/)/i);
    if (!path.startsWith("node_modules/")) continue;
    assert.doesNotMatch(path, /node_modules\/(?:@earendil-works\/|typebox\/)/);
    assert.ok(deps.some((dep) => path.startsWith(dep + "/")), "Unexpected bundled file: " + path);
  }
  for (const dep of deps) {
    const { version, license } = lock.packages[dep];
    const name = dep.split("node_modules/").at(-1);
    assert.ok(entries.includes(dep + "/package.json") && entries.includes(dep + "/LICENSE"), "Missing dependency or license: " + name);
    assert.ok(notices.includes("[" + name + "]") && notices.includes("| " + version + " | " + license + " |"), "Review notices: " + name);
  }

  const prefix = join(work, pkg.name);
  mkdirSync(prefix);
  npm(prefix, "install", "--prefix", prefix, "--offline", "--no-save", "--legacy-peer-deps", tarball);
  const installed = join(prefix, "node_modules", pkg.name);
  for (const file of shared) assert.ok(readFileSync(join(installed, file)).equals(readFileSync(join(root, file))), file);
  for (const dep of deps) assert.equal(json(join(installed, dep, "package.json")).version, lock.packages[dep].version);
  execFileSync(process.execPath, [join(root, "scripts/verify-install.mjs"), installed, ...(combined ? ["--bundle"] : [])],
    { cwd: root, stdio: "inherit" });
  const hash = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  return { filename, hash };
}

try {
  const stage = join(work, "bundle");
  mkdirSync(stage);
  for (const file of ["package.json", "package-lock.json", "README.md", "THIRD_PARTY_NOTICES.md"]) {
    copyFileSync(join(bundleDir, file), join(stage, file));
  }
  for (const file of shared) {
    mkdirSync(dirname(join(stage, file)), { recursive: true });
    copyFileSync(join(root, file), join(stage, file));
  }
  npm(stage, "ci", "--legacy-peer-deps");
  const archives = [packAndVerify(root, core), packAndVerify(stage, bundle)];
  const checksums = archives.map(({ hash, filename }) => hash + "  " + filename + "\n").join("");
  for (const { filename } of archives) renameSync(join(work, filename), join(output, filename));
  writeFileSync(join(output, "SHA256SUMS"), checksums);
  console.log("Verified artifacts in dist/:\n" + checksums);
} finally {
  rmSync(work, { recursive: true, force: true });
}
