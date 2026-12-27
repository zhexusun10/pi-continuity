# pi-continuity-bundle

A single install for [pi-continuity](https://github.com/zhexusun10/pi-continuity) and the full [@narumitw/pi-usage](https://www.npmjs.com/package/@narumitw/pi-usage) extension. Pi provides the runtime. Use current Pi with Node.js 22.19+.

## Install one edition

```bash
pi install npm:pi-continuity-bundle
```

Restart Pi or run `/reload`. Verify with `/pi-continuity status` and `/usage`.

**Do not load two copies of either extension.** If you already use pi-usage, prefer `pi install npm:pi-continuity` instead. To switch to the bundle, check `pi list` and remove any standalone installs of pi-continuity and pi-usage from the same scope first. A Git checkout of the repository root loads only the standalone edition.

## What runs

- pi-continuity recovers interrupted turns through public session boundaries. It does not inject continuation prompts or rewrite failed turns. A continuation is a new model request and may be billable.
- The bundled pi-usage extension supplies its own commands, including `/usage` and `/fast`, UI and provider integrations. It may contact usage services with Pi's configured credentials independently of pi-continuity. See the [upstream documentation](https://unpkg.com/@narumitw/pi-usage@0.73.0/README.md) before enabling it.
- Explicit provider cooldowns take priority. For a known pi-usage reset, pi-continuity rechecks quota every 10 minutes by default and can resume early on a confirmed refill. The original monitoring horizon is 30 days. Without a reliable initial reset, the fallback retries the task every 10 minutes for up to 5 hours.

```bash
# Up to 24 hours of fallback attempts; check every 30 minutes.
pi --continuity-usage-poll-hours=24 --continuity-usage-poll-minutes=30
# Disable fallback model attempts without disabling quota monitoring.
pi --continuity-usage-poll-hours=0
```

`/pi-continuity usage off` cancels continuity's lookup or monitored wait, not pi-usage's own activity. Use the standalone edition if you do not want pi-usage loaded. Keep Pi running: timers are not persistent.

## Update or remove

```bash
pi update npm:pi-continuity-bundle
pi remove npm:pi-continuity-bundle
```

For recovery controls, limitations and evidence, see the [project README](https://github.com/zhexusun10/pi-continuity#readme) or [简体中文](https://github.com/zhexusun10/pi-continuity/blob/main/docs/README.zh-CN.md). This is an independent distribution, not an official Pi or pi-usage release. Bundled components retain their licenses; see THIRD_PARTY_NOTICES.md.
