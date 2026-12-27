# Changelog

## [0.6.0] - 2026-12-27

### Added

- Two alternative installs from the same recovery source: standalone `pi-continuity` and `pi-continuity-bundle` with the full `@narumitw/pi-usage@0.73.0` extension. Install only one copy of each extension.

- Configure fallback polling with `--continuity-usage-poll-hours` (default 5, zero disables polling) and `--continuity-usage-poll-minutes` (default 10, must be positive). Both accept decimals.
- Optional read-only `pi-usage` refresh via `usage:query:v1`. Validate the report and use the latest exhausted chat window for the active provider/model, with a maximum wait of 30 days including slack. Unavailable or unsuitable initial reports fall back to bounded polling. Model changes and stale contexts cancel the old recovery.
- Recheck pi-usage during a known reset wait at the configured polling interval. Resume early on confirmed capacity across all relevant windows, keep the previous deadline on failed checks, and never extend the original 30-day horizon. Explicit provider cooldowns remain authoritative.
- Enable or disable lookup independently with `--continuity-usage-lookup=false` or `/pi-continuity usage off|on`.
- Recognize Chinese GLM `1308/1310/1316-1321` quota errors, Kimi HTTP 403 weekly usage limits, and OpenCode Go `GoUsageLimitError` with retry guidance. Mere 403 quota mentions and account arrears remain terminal; GLM 1316/1317 overage restrictions do not block subscription recovery.
- Virtual-clock tests for pi-usage happy path, unavailable/rejected/timeout fallback, cancellation, disabled recovery, budget fallback, and quota classification.

### Changed

- Development and CI now test the current npm `latest` Pi release via `npm run pi:latest`. Pi stays host-provided at runtime; direct Pi development pins are removed.

### Removed

- The implicit 20-minute extension after a polling window is exhausted. Every request now uses the same configured window.
- The obsolete `--continuity-checkpoint-max-chars` flag and `checkpointMaxChars` option. Remove the flag from launch scripts; no replacement is needed.

## [0.5.0] - 2026-11-13

### Added

- Bounded recovery for generic `Error: {"detail":"Bad Request"}`, missing diagnostics, and unknown provider errors. `--continuity-unknown-retries` defaults to 2, also consuming the shared stream and total budgets.
- Explicit cooldown/retry parsing for milliseconds through days, `h`/`s`/`min`/`miutes` and common aliases, compound/fractional durations, unit-suffixed snake/kebab/camel fields, numeric Retry-After seconds, and RFC-style Retry-After dates. Use the longest valid hint; reject malformed or unrelated numbers and preserve approximate-minute margins.
- Unit-appropriate status output and deterministic regression coverage for parsing, budgets, cancellation, no prompt injection, raw history/usage, and queue ordering.

### Changed

- Validate and pin development dependencies to **Pi 1.5.2**, retaining host-provided runtime peers and the 0.4.0 no-prompt-injection policy.
- Move all extension-owned waits to live `turn_end`; settlement no longer sleeps. Native recovery still gets first refusal after waiting and can add its own backoff, increasing delay relative to Pi alone.
- Preserve the error assistant tail until queued input is selected, then omit its broken protocol at request time. No partial text, hidden checkpoint, or interrupted-tool note is replayed.

### Fixed

- Recover successful reasoning-only responses with no visible answer/tool call using the bounded empty-response policy.
- Distinguish user/request cancellation from transient HTTP/2 cancellation; classify HTTP status from explicit prefixes/fields rather than request IDs, byte counts, or reset minutes.
- Prevent `/pi-continuity on` from bypassing invalid configuration and record input interruption before asynchronous enqueue.
- Sanitize native truncated-tool continuations even after extension budget exhaustion, without adding a continuation or leaving orphan results. Zero total cap leaves native protocol filtering to Pi while still excluding legacy prompt artifacts.
- Retire active content-edited/restored legacy artifacts while avoiding duplicate omissions. Fix zero-tail character bounds in deprecated compatibility helpers.

## [0.4.0] - 2026-11-05

### Changed

- Validate and pin the development dependencies to **Pi 1.5.0**; the 172-test suite, `npm run check`, and offline load verification pass against 1.5.0.
- Removed hidden checkpoint/prompt injection. Recovery now uses only append-only `context_edit` projection omissions, `continue: true` boundary decisions, and non-context `custom` metadata. Interrupted partial text/reasoning is intentionally dropped instead of being replayed as a model-visible prompt.
- Legacy `pi-continuity-checkpoint` and any `pi-continuity` custom messages are always omitted from model context, including when recovery is disabled or flags fail closed. Omission wins over a prior context replacement so the boundary remains runnable, while already-omitted targets are not edited twice.
- `--continuity-checkpoint-max-chars` and `checkpointMaxChars` remain accepted for compatibility but are deprecated no-ops; the flag still validates its old upper bound. The prompt-building helper `checkpointContent` was removed; the deprecated partial helpers (`readablePartial`, `limitPartial`, `mergePartial`) remain for API compatibility but are not used by the extension.

## [0.3.1] - 2026-10-24

### Fixed

- Treat TLS certificate validation failures as terminal instead of transient, even when wrapped as `TLS handshake failed: ...`. The broad TLS/network patterns previously matched `TLS handshake failed: certificate has expired`, which retried a deterministic error. A reset connection (`ECONNRESET`) and a TLS handshake failure without a certificate cause remain retryable.

## [0.3.0] - 2026-10-23

### Changed

- Validate and pin the development dependencies to **Pi 1.4.0** (was 1.1.0); the 171-test suite, `npm run check`, and offline load verification pass against 1.4.0.
- Guidance-less usage-limit polling now waits 10 minutes per attempt (was 15). The bounded window is still 5 hours (30 attempts).
- Once a 5-hour polling window has been exhausted (the extension gave up), later windows add a 20-minute buffer and use 5 hours 20 minutes (32 attempts). A provider's usage window is commonly 5 h, so a later window that started when the task resumed could otherwise give up at the same instant the provider reset. The counter is per session and resets on `session_start`.

### Fixed

- Classify bare `stream error` wrappers as transient so recovery no longer fails closed on provider/proxy messages such as `Stream error occurred` or Go HTTP/2 relays reporting `stream error: stream ID 1; PROTOCOL_ERROR; received from peer`. Permanent, context-overflow, and usage/billing checks still run first, so `stream error: invalid API key`, `stream error: context_length_exceeded`, and `stream error: insufficient_quota` remain terminal.

## [0.2.1] - 2026-10-15

### Changed

- Expanded the default continuation limits to over 10:
  - `--continuity-max-resumes`: increased from 8 to 16 per user request.
  - `--continuity-stream-retries`: increased from 6 to 12 attempts (3 attempts at 5 seconds, followed by 9 attempts at 10 seconds).
- Enhanced runtime robustness across providers and edge cases:
  - Expanded transient error classification to cover Cloudflare 5xx edge codes (`520`–`526`), HTTP/2 stream errors (`ERR_HTTP2_STREAM_ERROR`, `ERR_STREAM_PREMATURE_CLOSE`, `RST_STREAM`, `GOAWAY`), network failure variations (`failed to fetch`, `network request failed`, `connection reset by peer`, `bad gateway`, `gateway timeout`), and server overload conditions.
  - Expanded output truncation detection to recognize provider `finish_reason: max_tokens` and related token limit variants.
  - Hardened defensive type guards and null-safety across `recoveryReason`, `readablePartial`, `limitPartial`, `streamDelay`, and `unexecutedToolsSuffix` to guard against malformed messages, non-array content, and duplicate tool names.

## [0.2.0] - 2026-10-11

### Added

- Bounded 15-minute polling for subscription usage limits without an advertised reset time (for example a Codex mid-stream `Codex error: The usage limit has been reached`). It retries the same task for up to 5 hours (20 attempts), then gives up and preserves the raw failure. The poll has its own bound, independent of `--continuity-max-resumes`, and is disabled by `--continuity=false` or `--continuity-max-resumes=0`.
- Virtual-clock coverage for the poll cadence, the 5-hour give-up, resume-cap independence, terminal billing/quota exclusion, and cancellation/queued input.

### Changed

- Split account/usage-limit classification: `insufficient_quota`, `quota exceeded`, `out of budget`, `billing`, and `available balance` remain terminal, while subscription usage-limit errors without valid minute guidance now use the bounded poll. Timed `Try again in ...` recovery is unchanged and still consumes the total resume budget.

## [0.1.1] - 2026-10-11

### Added

- PNG and GIF/MP4 mechanism illustrations with reproducible rendering source and explicit provenance; no new model experiments.
- Gallery image/video metadata.
- Explicit `terminated` / `TypeError: terminated` regression coverage for native retry, bounded fallback, safe partial context, cancellation, and queued steering input.
- Provider-independent timed recovery for `Try again in ~N min.` / `Retry in N mins/minutes` errors, including ChatGPT/Codex API/login paths. Wait the advertised minutes, add 30 seconds for approximate rounding, and continue the same task within the total recovery budget.
- Virtual-clock regression coverage for five-hour waits, native 429 ordering, exact/approximate zero-minute guidance, cancellation/off/queued input, protocol safety, and timer overflow.

### Changed

- Validate compatibility against Pi 1.0.3 and 1.1.0, and pin the AgentSession, pi-ai, and agent-core development peers to 1.1.0. Pi's native below-limit length recovery remains distinct from the extension's bounded continuation for hard output-cap stops; raw stop reasons and usage are not rewritten.
- Lead English/Chinese documentation with the paper-based case for robust loop engineering.
- Clarify CLI and AgentSession SDK support, and the adapter requirement for direct core-loop integrations.
- Merge same-request readable partial checkpoints into one bounded active context and omit stale recovery artifacts from later requests without rewriting raw history.
- Expand common transient transport/provider error patterns while keeping deterministic and unknown errors fail-closed.
- Reduce the default extension continuation cap to 8 and add a bounded `--continuity-checkpoint-max-chars` control (default 12,000; maximum 64,000).
- Use session-like public boundary retry for extension fallbacks, retaining hidden context only for bounded readable partial checkpoints and interrupted-tool notes.
- Extend default stream fallback to six attempts: three 5-second waits followed by three 10-second waits.
- Report pending recovery time and timed-limit counts through `/pi-continuity status`.

## [0.1.0] - 2026-10-04

### Added

- Output-cap continuation for text, thinking-only, empty, mixed, and tool-call responses using Pi's actionable boundary hooks.
- Safe quoted partial checkpoints, preserving raw history while omitting invalid interrupted protocol content from model context.
- Native-first stream recovery with a broader transport-error classifier, bounded extra fallback, and fixed-delay waits.
- Continuation for genuinely stopped tool-call tails, with opt-out for deliberately terminal tools.
- Per-user-request budgets, CLI flags, session status/toggles, and cancellation/queued-input guards.
- Unit and real AgentSession/faux-provider integration tests, offline RPC installation verification, and Linux/Windows CI.
- English/Chinese documentation and version-pinned paper/source evidence with explicit limitations.
