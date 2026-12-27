# Contributing

Use English for issues, pull requests, and primary documentation; Chinese translations are welcome.

```bash
npm ci --ignore-scripts --omit=peer
npm run pi:latest
npm run release:check
```

Use `npm run pi:latest` before checks to test against the current npm release without saving a Pi version to the manifest or lockfile. To reproduce a locked run, use `npm ci --ignore-scripts` instead of the first two commands. Record the resolved Pi versions when reporting results.

The release check builds and verifies both editions under `dist/`. Edit recovery code only in the root `extensions/` and `lib/` directories. `packages/bundle/` holds packaging metadata and third-party notices, not a second copy of the extension. See [Releasing](docs/releasing.md) for updating the bundle lockfile and checking tarballs.

Keep the runtime extension free of direct network/filesystem access, telemetry, and core patches. Pi owns model requests, tool execution, and session persistence. Use public actionable boundaries; do not hide failures by changing stopReason to a successful value.

Every recovery change needs regression coverage for normal final text, cancellation, pending user input, native retries, bounded spending, and protocol safety. Use the in-memory faux provider and real AgentSession fixture, not real credentials or paid providers. Keep direct development dependencies pinned; host-provided Pi packages stay peer dependencies with `*` ranges.

Report real model measurements separately from deterministic control-flow tests. Include versions, provider/model, tools, prompts, all retry/compaction/time/token budgets, baseline, repetitions, and failure accounting. Do not infer reward improvements from the paper's matched pairs or synthetic recovery tests.

For documentation media, use [the illustration renderer](docs/assets.md). Do not turn storyboard paths into claimed benchmark results or present them as live session recordings. Rendering does not require running tests or models.

When reporting a bug, remove private prompts, sensitive reasoning, tool arguments, paths, and credentials from session excerpts. Include final stopReason/errorMessage and whether the harness waits for agent_settled.
