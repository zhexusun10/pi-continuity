# Releasing both npm editions

The repository root builds **pi-continuity**. **pi-continuity-bundle** uses the same recovery files plus an independently registered pi-usage extension. Do not publish the source directories or a local preview. There is no automated publish step.

## Prepare and verify (no publishing)

1. Set the same version in `package.json` and `packages/bundle/package.json`; update `CHANGELOG.md`. Regenerate the lockfiles with `npm install --package-lock-only --ignore-scripts` at the root and `npm install --prefix packages/bundle --package-lock-only --legacy-peer-deps --ignore-scripts` for the bundle. Do not pin or bundle Pi host modules.
2. If updating pi-usage, verify its declared extension path, commands, public event contract and license. Update `packages/bundle/THIRD_PARTY_NOTICES.md` against the full locked dependency tree. The bundle uses `--legacy-peer-deps` so Pi peers come from the host.
3. Run:

```bash
npm ci --ignore-scripts --omit=peer
npm run pi:latest
npm run release:check
npm audit
npm audit --prefix packages/bundle --legacy-peer-deps
```

Record the actual Pi versions in the validation log. `npm ci --ignore-scripts` without the latest step can reproduce the root lockfile snapshot. `npm run release:check` runs type checks, offline tests, source loading, a dry run and `npm run pack:release`. The latter stages the bundle from the shared source and locked dependencies, inspects both archives, installs them locally with scripts and network disabled, and verifies the command sets in separate offline Pi sessions. Only the bundle should register `/usage` and `/fast`.

4. Review both archives under `dist/`. Check the exact versions and entry points, no credentials or private test workspaces, no Pi host runtime, no dependencies in the standalone archive and only the licensed dependency tree in the bundle. Verify `dist/SHA256SUMS` before publishing. Keep these artifacts intact; a rebuild must be verified again.
5. Push the tested commit and wait for Linux Node 22/24 and Windows CI. Test the GitHub source with `node scripts/verify-install.mjs git:github.com/zhexusun10/pi-continuity@<commit>` (replace the placeholder). The git source installs the standalone extension only.
6. Confirm `npm whoami`, the registry and publish permissions. Check both package names and target versions before taking any publication action. A registry 404 does not reserve a package name.

## Only after explicit publication authorization

For the 0.6.0 artifacts, publish the exact verified files, not the directories:

```bash
npm publish ./dist/pi-continuity-0.6.0.tgz --access public --ignore-scripts
npm publish ./dist/pi-continuity-bundle-0.6.0.tgz --access public --ignore-scripts
```

Authentication or OTP may be required. Never put credentials in the repository or logs. If only one upload succeeds, do not republish that immutable version. Resolve the second package independently.

Confirm the public dist-tags and version integrity for each package, then check installation from the registry:

```bash
node scripts/verify-install.mjs npm:pi-continuity@0.6.0
node scripts/verify-install.mjs npm:pi-continuity-bundle@0.6.0 --bundle
```

Tags and GitHub Releases require separate authorization. Do not claim a version is public until the registry confirms it. Gallery indexing and real-model performance are not guaranteed; paid benchmarks also require explicit approval.
