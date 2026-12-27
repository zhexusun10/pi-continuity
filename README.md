# pi-continuity

**Recover an interrupted Pi turn without replaying broken protocol state.**

[![CI](https://github.com/zhexusun10/pi-continuity/actions/workflows/ci.yml/badge.svg)](https://github.com/zhexusun10/pi-continuity/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pi-continuity)](https://www.npmjs.com/package/pi-continuity)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Pi latest](https://img.shields.io/badge/CI-Pi%20latest-blue.svg)](https://pi.dev)

[简体中文](docs/README.zh-CN.md) · [Design](docs/design.md) · [Evidence](docs/evidence.md) · [Source](extensions/index.ts)

## Why this exists

The empirical motivation is the paper's **Terminal-Bench 4.0** benchmark analysis in [Finding the Right Fit: Model–Harness Interactions across Agent Tasks](https://arxiv.org/html/2610.00917), §5.1. It reports that openJiuwen resumed **100** runs after output caps, **48** later scored above zero, and resumption was decisive in **2 of 6** inspected matched pairs. The same analysis reports provider-stream failures in **25 of Kimi's 62 PI runs on TB4**, tying part of the problem to harness resilience.

These benchmark observations motivate a concrete engineering question: when a response boundary is caused by an output cap, a broken stream, or a tool-call ending, should the harness settle the task immediately? pi-continuity answers by preserving safe progress, letting Pi's native recovery run first, and requesting another model turn through Pi's public session boundary when the turn is still recoverable. The paper, Pi source revision, and repository validation are documented in [Evidence](docs/evidence.md).

## Install

Use the latest stable Pi with Node.js 22.19+ and actionable session boundaries. **Choose one edition.** Both run the same recovery code and use Pi's host modules.

| Edition | Install | Choose this if… |
| --- | --- | --- |
| Standalone | `pi install npm:pi-continuity` | You already have pi-usage or want recovery without any bundled dependencies. |
| Bundle (from v0.6.0) | `pi install npm:pi-continuity-bundle` | You want recovery and the full [pi-usage](https://www.npmjs.com/package/@narumitw/pi-usage) extension in one install. |

The bundle also loads pi-usage's UI, `/usage`, `/fast` and provider integrations. It can contact usage services independently of recovery. `/pi-continuity usage off` only stops lookups initiated by pi-continuity. For the standalone edition from GitHub, use `pi install git:github.com/zhexusun10/pi-continuity`.

Run `pi list` before switching. Remove other copies of pi-continuity and pi-usage from the same scope before installing the bundle. Restart Pi or run `/reload`, then check `/pi-continuity status`. SDK users must load and bind the extensions to the same `AgentSession` used for model runs.

## What changes?

| When Pi would stop | pi-continuity |
| --- | --- |
| `stopReason: "length"`: text, reasoning-only, empty, mixed, or tool-call output | Omits the interrupted protocol and requests the next turn at `turn_end`. Partial text/reasoning is never injected. |
| A failed provider stream, including `terminated` / `TypeError: terminated` | Lets native retry run first, then schedules bounded fallback if needed. No checkpoint or hidden prompt is injected. |
| Explicit retry guidance: `cooldown: 12s`, `Try again in ~N min.`, `Retry-After`, etc. | Waits the advertised duration before native retry or fallback. Supports milliseconds through days, compounds, common minute misspellings, and explicit retry fields. |
| Provider usage limit **without** a reset time (for example `Codex error: The usage limit has been reached`) | Tries an optional [pi-usage reset lookup](#usage-limits) first. Otherwise retries on a fixed schedule (default: every 10 minutes for up to 5 hours), then stops and preserves the raw failure. |
| Generic `Error: {"detail":"Bad Request"}`, missing error details, or unrecognized provider errors | Tries at most **2** extra recoveries by default, also consuming the shared stream and total budgets. Known permanent causes are excluded first. This is a bounded fallback, not evidence that a 400 error is transient. |
| Successful but empty or reasoning-only output with no visible answer/tool call | Omits the incomplete assistant response and requests another model turn using the bounded stream-recovery budget. |
| A run that ends with a tool call after the tool result | Keeps the completed tool result and requests one next model turn at `agent_before_settle`; it does not add a synthetic user instruction or rerun the tool. |

The extension uses Pi's public session boundary API: `context_edit` repairs the next model projection and `continue: true` asks the `AgentSession` to call its next model turn. It does not inject a synthetic `Continue` user message, a hidden checkpoint, or any other model-visible prompt. Partial text/reasoning from the interrupted response is deliberately dropped; only append-only session metadata (which does not enter model context) is added for recovery accounting.

An ordinary tool call already causes Pi to continue. The extension does not add an extra turn to every tool call. Normal final text, explicit aborts, authentication errors, safety rejections, and diagnosed permanent errors (including invalid parameters, expired credentials, certificate failures, and local programming errors) are not retried. Undiagnosed errors use the small unknown-error cap; `--continuity-unknown-retries=0` restores fail-closed behavior for them. Billing/quota limits remain terminal; subscription limits with no usable reset time fall back to bounded polling. Input-context errors remain Pi's compaction responsibility. Clearly reported output-cap errors are supported when a provider represents them as `error` instead of `length`.

## How it works

For an interrupted assistant response, the extension reads the projected session context and preserves raw history while repairing only the next model projection:

1. It identifies the response boundary from the assistant stop reason and the projected content.
2. It appends `context_edit` entries for the interrupted assistant and synthetic results that cannot be replayed safely.
3. It returns `continue: true`. Pi commits the boundary drafts and starts the next model turn.

No checkpoint text, quoted partial, or hidden instruction from the interrupted response is added to model context. The next request sees the original task and any completed tool results, with broken protocol blocks omitted. Reasoning in earlier completed assistant turns is not stripped by this extension.

All extension-owned waits run at `turn_end`, where the public cancellation signal is live; settlement never sleeps. Short stream/empty/unknown recovery uses the staged delay and spending caps, with a separate default ceiling of 2 unknown-error attempts. Native retry still gets first refusal after waiting and may apply its own backoff, so native-recognized errors can wait longer than with Pi alone. Cancellation, queued input, or disabling recovery interrupts the wait; directly queued work is polled once per second. Error-turn `continue` alone cannot replace the wait because core hard-exits finalized errors. Settlement respects pending continuations.

When input is queued after an error, the assistant tail is retained until Pi selects that input, then omitted by the context hook. This avoids delaying follow-up input by an extra old-task request, without injecting partial text or hidden instructions.

A truncated tool call is never executed by this extension and is omitted from the next model projection. Pi's core handles truncated tool calls safely; the model must re-issue any still-needed work with complete arguments. A completed tool result remains available for tool-tail recovery.

The session history is append-only. `context_edit` changes model projection, not raw history or usage records. Recovery markers are plain session metadata and do not become model messages. The extension does not persist partial text/reasoning as model context, but raw session history may still contain sensitive content.

## Usage limits

**Advertised cooldown/reset.** Explicit finalized error guidance such as `cooldown: 12s`, `retry in ...`, `retry after ...`, `try again in ...`, `please wait ...`, and `reset in ...` is recognized independently of provider or login. Colons (`:`/`：`), `=`, spaces, case differences, and common key naming styles are supported.

| Unit | Accepted forms |
| --- | --- |
| Milliseconds | `ms`, `msec`, `msecs`, `millisecond(s)` |
| Seconds | `s`, `sec`, `secs`, `second(s)` |
| Minutes | `m`, `min`, `mins`, `minute(s)`; common typos `miutes`, `minuites`, `mintues` |
| Hours | `h`, `hr`, `hrs`, `hour(s)` |
| Days | `d`, `day(s)` |

Examples: `cooldown: 0.25s`, `cooldown is 2miutes`, `retry in 1h2min3s`, and `retry after 1 hour, 2 minutes and 3 seconds`. Decimal durations are rounded up to whole milliseconds. JSON fields such as `retry_after`, `retryAfterMs`, `cooldown_seconds`, `retry_after_minutes`, and `retryDelay: "3.5s"` are supported: a unit suffix specifies the numeric field's unit. Unitless `Retry-After: 120` / `retry_after: 120` means seconds; bare `cooldown: 120` is ambiguous and is not accepted. `Retry-After` also accepts an RFC-style HTTP date, but arbitrary date strings and unrelated timeout/request-ID numbers are not inferred.

Exact values wait their stated duration. Approximate `~`, `≈`, `about`, or `approximately` adds half the smallest advertised unit as rounding margin: `~2 min` adds 30 seconds; `~2 s` adds 500 ms. This retains Pi/Codex's 30-second margin for `Try again in ~N min.`. When several valid hints appear, the longest delay wins. Negative/non-finite/unsafe values, malformed compounds, scientific notation, and unsupported units such as months are rejected.

**No advertised reset.** If the optional lookup below cannot supply a reset, the extension retries the same task every **10 minutes** for up to **5 hours** (30 attempts) by default. Every request uses the same settings. Each retry can make a real model request.

Set the window with `--continuity-usage-poll-hours` and the interval with `--continuity-usage-poll-minutes`. Both accept decimals. The last wait is shortened to fit the window: a 15-minute window and a 6-minute interval produce attempts at 6, 12 and 15 minutes if failures are immediate. Set the window to `0` to disable fallback model requests only. The interval also controls pi-usage rechecks. Neither setting overrides an explicit provider cooldown.

**Optional pi-usage reset lookup.** With [`@narumitw/pi-usage`](https://www.npmjs.com/package/@narumitw/pi-usage) loaded separately or through the bundle, pi-continuity requests a read-only refresh over `usage:query:v1` when a recognized usage limit has no valid retry guidance and a timed resume is available. This can cause **pi-usage** to contact the provider's usage service. The standalone edition has no runtime dependencies. Set `--continuity-usage-lookup=false` or run `/pi-continuity usage off` to skip the lookup without disabling cooldown recovery or polling.

Only a fresh report for the current provider can supply a reset. The extension uses the latest exhausted chat window applicable to the selected model, excluding unrelated model groups, MCP and spend. While waiting, it rechecks **usage, not the model**, every `--continuity-usage-poll-minutes` (default 10). A newer report showing capacity in every relevant window lets the task continue early. Updated forecasts can move the deadline in either direction. Failed, stale or incomplete reads keep the previous deadline. Rechecks can contact the provider's usage service but do not spend continuation attempts.

Each monitored wait is limited to **30 days** from the first accepted forecast, including up to 5 seconds of margin. If a later forecast extends beyond this horizon, the extension stops at the cap rather than forcing a known-blocked retry. If the **initial** lookup has no service, times out (15 seconds), returns an invalid or ambiguous report, or gives a reset beyond 30 days, the extension falls back to model polling. A stale context or model change cancels the old recovery instead. Recognized errors include GLM `1308/1310/1316–1321` and Kimi's explicit HTTP 403 weekly usage exhaustion; a 403 merely mentioning usage limits is not enough.

The wait runs at `turn_end`, while Pi's public cancellation signal is still active, **before** native retries can ignore the reset time. After waiting, native recovery gets first refusal; otherwise `agent_before_settle` requests the next model turn. Escape/SDK abort, `/pi-continuity off`, new input, session reset, or shutdown interrupts the wait. Directly queued SDK input is checked at least once per second. `/pi-continuity status` shows the remaining wait and poll progress. Keep Pi running; restart/reload does not restore a pending timer.

Timed-limit continuations count toward `--continuity-max-resumes`, not the stream sub-cap. Fallback polling uses its own time and attempt limits instead. `--continuity-stream-retries=0` and the 10-second stream delay cap do not disable or shorten either usage-limit path. Authentication, safety, and input-context errors remain excluded even if they contain usage-limit wording. Without valid retry guidance, `insufficient_quota`, `quota exceeded`, `out of budget`, `billing`, and `available balance` remain terminal.

## Controls

```text
/pi-continuity
/pi-continuity status
/pi-continuity off
/pi-continuity on
/pi-continuity usage off
/pi-continuity usage on
```

`status` reports counts, the lookup setting and the polling schedule without partial content. `usage off` cancels an active lookup or its reset wait without scheduling another continuation. It does not change pi-usage's own settings. Toggling applies to the loaded session; `/reload` restores CLI defaults. Invalid flags keep recovery disabled even after `/pi-continuity on`; fix the configuration and reload. Turning recovery off does not erase history or disable native retry. Legacy pi-continuity prompt artifacts are still excluded from model context when recovery is off, zero-budgeted, or fails closed.

| Common flags | Default | Meaning |
| --- | ---: | --- |
| `--continuity` | `true` | Enable extension recovery. Use `--continuity=false` to disable it. |
| `--continuity-usage-poll-hours` | `5` | Fallback model polling window in hours. `0` disables this fallback only. |
| `--continuity-usage-poll-minutes` | `10` | Minutes between usage rechecks or fallback model requests. Must be positive. |
| `--continuity-usage-lookup` | `true` | Allow optional pi-usage lookup and monitoring. `false` leaves other recovery paths enabled. |
| `--continuity-max-resumes` | `16` | Maximum extension-scheduled model turns per actual user request. `0` disables extension recovery; `unlimited` removes this total cap. |

| Advanced flags | Default | Meaning |
| --- | ---: | --- |
| `--continuity-stream-retries` | `12` | Shared cap for extra stream/empty/unknown recoveries after native retry. Default phases: 3 attempts at 5 seconds, then 9 at 10 seconds. `0` disables these fallbacks. |
| `--continuity-unknown-retries` | `2` | Additional cap for undiagnosed errors, also bounded by stream/total caps even with `max-resumes=unlimited`. `0` disables unknown-error recovery. |
| `--continuity-stream-delay-ms` | `5000` | Live-boundary delay before native recovery or fallback. Extension attempts 1–3 use the base; later phases use 2x, capped at 10 seconds. |
| `--continuity-tool-tail` | `true` | Recover a settled tool-call ending. Set `false` for intentionally terminal structured-output or handoff tools. |

Boolean flags take explicit values such as `--continuity=false`; they are not presence-only flags. Polling does not consume `--continuity-max-resumes`, but `--continuity=false` or `--continuity-max-resumes=0` disables it along with other extension recovery.

```bash
pi --continuity-max-resumes 20 --continuity-stream-retries 12
pi --continuity-usage-poll-hours=24 --continuity-usage-poll-minutes=30
pi --continuity-stream-delay-ms 5000
pi --continuity-tool-tail=false
```

Budgets reset on an actual new user request, not on every `agent_start` emitted by native retry. The extension total cap and stream sub-cap limit extension-scheduled turns; Pi native retries, provider-internal retries, normal tool loops, and nested model calls have their own policies. These are not global cost budgets. Use a harness-level deadline and token/call budget for unattended runs.

## CLI, SDK, and core-loop boundaries

| Integration | Requirement |
| --- | --- |
| Pi CLI: TUI, RPC, JSON, or print | Install the package normally; Pi's coding-agent runtime loads and binds the extension. |
| `AgentSession` SDK | Load the factory through the resource loader and call `session.bindExtensions(...)` on the same session that receives the prompt. Await `session.prompt()` through settlement or observe `agent_settled`. |
| Direct `pi-agent-core` `Agent` or `agentLoop()` | This package does not attach to a bare core loop. A separate adapter must implement equivalent persistence and boundary behavior. |

`agent_end` can occur before native retry, compaction, queued input, or extension recovery has finished. Consumers that need the final result must wait for `agent_settled` or the completed `session.prompt()` promise.

## Limits

- A recovery turn is a fresh model request. It does not restore provider decoder state or guarantee exact continuation from a token boundary.
- A model can still repeat work, miss context, or stop incorrectly. Check task results independently.
- Provider-specific error wording differs. The classifier covers Pi's retry classifier and common HTTP/transport failures; new or ambiguous errors receive only the small unknown-error budget. Persistent bad requests may require configuration or provider fixes, not more retries.
- The extension cannot recover a killed process, a provider stream that never finalizes, an unbounded tool, content the provider never exposed, or exhausted credits.
- No partial text/reasoning, checkpoint, or other hidden prompt is injected. Raw history can still contain sensitive content.
- Other extensions can replace boundary drafts or continuation decisions. Load order remains a composition boundary.

The benchmark figures above are the paper's Terminal-Bench 4.0 results. This repository's deterministic suite and in-memory AgentSession tests validate extension control flow and package loading; the source attribution and methodology are collected in [evidence.md](docs/evidence.md).

## Development

```bash
npm ci --ignore-scripts --omit=peer
npm run pi:latest
npm run release:check
pi -e .
```

`npm run release:check` runs type checks, tests, offline loading and package checks for both editions. It writes verified tarballs and their SHA-256 checksums to `dist/` without publishing.

`npm run pi:latest` resolves the npm `latest` tags for the Pi peers in this checkout and prints the versions under test. It does not modify the lockfile or update a global Pi installation. To reproduce the lockfile snapshot instead, use `npm ci --ignore-scripts` without the refresh step.

Tests use Pi's real `AgentSession` and in-memory faux provider. They make no real model requests and use no API keys or paid provider calls. The suite covers generic Bad Request and unknown-error caps, reasoning-only completion, terminal-cause exclusions, output-cap shapes, native retry ordering, fallback budgets, staged delays, virtual five-hour usage-limit waits, configurable polling intervals and fixed windows, reset rounding, cancellation, queued input, protocol omissions, tool execution safety, and package loading.

The repository also contains optional illustration tooling. See [docs/assets.md](docs/assets.md) to regenerate the PNG/GIF/MP4 storyboard. It does not run Pi or access a provider.

## Update and remove

```bash
pi update npm:pi-continuity
pi remove npm:pi-continuity
# For the bundle instead:
pi update npm:pi-continuity-bundle
pi remove npm:pi-continuity-bundle
# For GitHub installations:
pi update git:github.com/zhexusun10/pi-continuity
pi remove git:github.com/zhexusun10/pi-continuity
```

Restart Pi or run `/reload` afterwards. Removing the extension stops future recovery but does not erase existing session entries.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [the release checklist](docs/releasing.md) for repository workflows.

## License

MIT. An independent community package, not an official Pi product.
