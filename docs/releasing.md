# Releasing pi-continuity

Build and verify the standalone **pi-continuity** tarball. There is no automated publish step.

## Prepare and verify (no publishing)

1. Update the version in `package.json` and the matching `CHANGELOG.md` entry. Regenerate the lockfile with `npm install --package-lock-only --ignore-scripts`. Keep Pi host-provided and pi-usage optional.
2. Run:

```bash
npm ci --ignore-scripts --omit=peer
npm run pi:latest
npm run release:check
npm audit
```

Record the actual Pi versions in the validation log. `npm ci --ignore-scripts` without the latest step can reproduce the lockfile snapshot. `npm run release:check` runs type checks, offline tests, source loading, a dry run and `npm run pack:release`. The package check verifies every archive path against the allowlist, installs the tarball offline with scripts disabled, and verifies `/pi-continuity` in an isolated Pi session.

3. Review `dist/pi-continuity-<version>.tgz`. Check the version, single extension entry point and absence of credentials, test workspaces, Pi host modules and third-party dependencies. Verify `dist/SHA256SUMS` before publishing; a rebuild must be verified again.
4. Push the tested commit and wait for Linux Node 22/24 and Windows CI. Test the GitHub source with `node scripts/verify-install.mjs git:github.com/zhexusun10/pi-continuity@<commit>` (replace the placeholder). The git source installs the standalone extension only.
5. Confirm `npm whoami`, the registry, package name, target version and publish permissions.

## Only after explicit publication authorization

Publish only the verified standalone tarball. Never use a wildcard to select artifacts.

```bash
npm publish ./dist/pi-continuity-0.6.0.tgz --access public --ignore-scripts
```

Authentication or OTP may be required. Never put credentials in the repository or logs. Confirm the public dist-tag and version integrity before verifying the registry install:

```bash
npm view pi-continuity dist-tags
npm view pi-continuity@0.6.0 dist.integrity
node scripts/verify-install.mjs npm:pi-continuity@0.6.0
```

Tags and GitHub Releases require separate authorization. Do not claim a version is public until the registry confirms it. Gallery indexing and real-model performance are not guaranteed; paid benchmarks also require explicit approval.
