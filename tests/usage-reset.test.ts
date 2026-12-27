import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { recoveryReason, usageLimitDelayMs } from "../lib/continuity.ts";
import { USAGE_RESET_SLACK_MS, usageResetAt } from "../lib/usage-reset.ts";
import { fakeClock, until } from "./clock.ts";
import { createHarness } from "./harness.ts";

const NOW = 1_000_000;
const ready = (buckets: unknown[]) => ({ status: "ready", report: { buckets } });

test("usageResetAt picks the latest reset among exhausted buckets only", () => {
  assert.equal(usageResetAt(ready([
    { used: 100, limit: 100, resetsAt: NOW + 1000 },
    { used: 50, limit: 100, resetsAt: NOW + 9000 },
  ]), NOW), NOW + 1000);
  assert.equal(usageResetAt(ready([
    { used: 100, limit: 100, resetsAt: NOW + 1000 },
    { remaining: 0, resetsAt: NOW + 2000 },
  ]), NOW), NOW + 2000);
  assert.equal(usageResetAt(ready([{ remaining: 0, resetsAt: NOW - 1 }]), NOW), undefined);
  assert.equal(usageResetAt(ready([{ used: 50, limit: 100, resetsAt: NOW + 1000 }]), NOW), undefined);
  assert.equal(usageResetAt(ready([{ used: 100, limit: 100 }]), NOW), undefined);
  assert.equal(usageResetAt({ status: "unavailable", reason: "unsupported" }, NOW), undefined);
  assert.equal(usageResetAt({ status: "ready", report: { buckets: "bad" } }, NOW), undefined);
});

test("classifies Chinese GLM, Kimi 403 weekly, and OpenCode Go quota errors as usage limits", () => {
  const errors = [
    "Error: 429: {\"code\":\"1308\",\"message\":\"已达到 5 小时的使用上限。您的限额将在 2026-10-29 02:54:39 重置。\"}",
    "403 You've reached your weekly (7-day) usage limit. Your quota will reset when the current 7-day window ends.",
    "429: {\"type\":\"error\",\"error\":{\"type\":\"GoUsageLimitError\",\"message\":\"Monthly usage limit reached. Resets in 3 days. To resume, enable available balance usage.\"}}",
  ];
  for (const errorMessage of errors) {
    assert.equal(recoveryReason(fauxAssistantMessage("", { stopReason: "error", errorMessage })), "usage-limit", errorMessage);
  }
  assert.equal(usageLimitDelayMs(errors[2]!), 3 * 86_400_000);
  assert.equal(usageLimitDelayMs(errors[0]!), undefined);
});

test("uses an installed pi-usage reset time before falling back to polling", async (t) => {
  let resetAt = 0;
  let served = 0;
  const service: ExtensionFactory = (pi: ExtensionAPI) => {
    pi.events.on("usage:query:v1", (raw: unknown) => {
      const request = raw as { refresh?: boolean; respond: (result: unknown) => boolean };
      assert.equal(request.refresh, true);
      served++;
      const accepted = request.respond({
        status: "ready", providerId: "zai", source: "refresh", expiresAt: resetAt + 60_000,
        report: {
          providerId: "zai", providerName: "Z.AI", capturedAt: Date.now(), source: "fixture",
          semantics: { kind: "consumer-subscription", label: "fixture" },
          buckets: [{
            id: "five-hour", label: "5-hour window", used: 100, remaining: 0, limit: 100,
            unit: "percent", windowMinutes: 300, resetsAt: resetAt,
          }],
          metrics: [],
        },
      });
      assert.equal(accepted, true);
    });
  };
  const h = await createHarness({ before: service });
  t.after(h.cleanup);
  const clock = fakeClock(t);
  resetAt = Date.now() + 90 * 60_000;
  const errorMessage =
    "Error: 429: {\"code\":\"1308\",\"message\":\"已达到 5 小时的使用上限。您的限额将在 2026-10-29 02:54:39 重置。\"}";
  h.setResponses([fauxAssistantMessage("partial plan", { stopReason: "error", errorMessage }), fauxAssistantMessage("done")]);
  const run = h.session.prompt("Finish the task");
  await until(() => served === 1 && clock.pending() > 0);
  clock.advance(90 * 60_000 + USAGE_RESET_SLACK_MS - 1);
  await setImmediate();
  assert.equal(h.requests.length, 1);
  clock.advance(1);
  await run;
  assert.equal(h.requests.length, 2);
  assert.equal(h.continuations().length, 1);
  assert.equal(h.checkpoints().length, 0);
  assert.deepEqual(h.errors, []);
});
