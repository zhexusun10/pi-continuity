import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  recoveryReason, USAGE_POLL_DELAY_MS, usageLimitDelayMs,
} from "../lib/continuity.ts";
import {
  MAX_USAGE_RESET_MS, queryUsageReset, USAGE_QUERY_TIMEOUT_MS, USAGE_RESET_SLACK_MS, usageResetAt,
} from "../lib/usage-reset.ts";
import { fakeClock, until } from "./clock.ts";
import { allText, createHarness } from "./harness.ts";

const NOW = 1_000_000;
const ready = (buckets: unknown[]) => ({ status: "ready", report: { buckets } });
const GLM_ERROR =
  "Error: 429: {\"code\":\"1308\",\"message\":\"已达到 5 小时的使用上限。您的限额将在 2026-10-29 02:54:39 重置。\"}";

type UsageRequest = { refresh?: boolean; respond: (result: unknown) => boolean };

function usageService(
  handler: (request: UsageRequest) => void,
  onCall?: () => void,
): { factory: ExtensionFactory; calls: () => number } {
  let calls = 0;
  const factory: ExtensionFactory = (pi: ExtensionAPI) => {
    pi.events.on("usage:query:v1", (raw: unknown) => {
      calls++;
      onCall?.();
      handler(raw as UsageRequest);
    });
  };
  return { factory, calls: () => calls };
}

function readyReset(delayMs = 90 * 60_000) {
  return usageService((request) => {
    const resetAt = Date.now() + delayMs;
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
}

test("usageResetAt picks the latest reset among exhausted chat quota buckets only", () => {
  assert.equal(usageResetAt(ready([
    { id: "five-hour", unit: "percent", used: 100, limit: 100, resetsAt: NOW + 1000 },
    { id: "weekly", unit: "percent", used: 50, limit: 100, resetsAt: NOW + 9000 },
  ]), NOW), NOW + 1000);
  assert.equal(usageResetAt(ready([
    { id: "five-hour", unit: "percent", used: 100, limit: 100, resetsAt: NOW + 1000 },
    { id: "weekly", unit: "percent", remaining: 0, resetsAt: NOW + 2000 },
  ]), NOW), NOW + 2000);
  assert.equal(usageResetAt(ready([{ id: "monthly", label: "Monthly window", unit: "percent", remaining: 0, resetsAt: NOW + 31 * 86_400_000 }]), NOW), NOW + 31 * 86_400_000);
  assert.equal(usageResetAt(ready([
    { id: "mcp-monthly", label: "MCP monthly allowance", unit: "count", used: 100, limit: 100, resetsAt: NOW + 20 * 86_400_000 },
    { id: "five-hour", unit: "percent", used: 40, remaining: 60, limit: 100, resetsAt: NOW + 60_000 },
  ]), NOW), undefined);
  assert.equal(usageResetAt(ready([{ id: "spend", unit: "usd", used: 10, limit: 10, resetsAt: NOW + 86_400_000 }]), NOW), undefined);
  assert.equal(usageResetAt(ready([{ id: "five-hour", unit: "percent", used: 100, limit: 100, resetsAt: NOW - 1 }]), NOW), undefined);
  assert.equal(usageResetAt(ready([{ id: "five-hour", unit: "percent", used: 100, limit: 100, resetsAt: NOW + MAX_USAGE_RESET_MS + 1 }]), NOW), undefined);
  assert.equal(usageResetAt(ready([{ unit: "percent", used: 100, limit: 100 }]), NOW), undefined);
  assert.equal(usageResetAt({ status: "unavailable", reason: "unsupported" }, NOW), undefined);
  assert.equal(usageResetAt({ status: "ready", report: { buckets: "bad" } }, NOW), undefined);
});

test("classifies provider quota errors without numeric guidance", () => {
  for (const errorMessage of [
    GLM_ERROR,
    "403 You've reached your weekly (7-day) usage limit. Your quota will reset when the current 7-day window ends.",
    "429: {\"type\":\"error\",\"error\":{\"type\":\"GoUsageLimitError\",\"message\":\"Monthly usage limit reached. Resets in 3 days. To resume, enable available balance usage.\"}}",
    "429 {\"code\":\"1318\",\"message\":\"locked\"}",
  ]) {
    assert.equal(recoveryReason(fauxAssistantMessage("", { stopReason: "error", errorMessage })), "usage-limit", errorMessage);
  }
  assert.equal(usageLimitDelayMs("429: {\"type\":\"error\",\"error\":{\"type\":\"GoUsageLimitError\",\"message\":\"Monthly usage limit reached. Resets in 3 days. To resume, enable available balance usage.\"}}"), 3 * 86_400_000);
  assert.equal(usageLimitDelayMs(GLM_ERROR), undefined);
});

test("does not let quota wording override auth, safety, terminal, or context errors", () => {
  for (const errorMessage of [
    "403 {\"error\":{\"message\":\"usage limit policy: invalid api key\"}}",
    "403 usage limit; access token expired",
    "403 usage limit; content filtered by safety policy",
    "403 usage limit; request was aborted by user",
    "429 {\"message\":\"您的额度已用完，请充值。\"}",
  ]) {
    assert.equal(recoveryReason(fauxAssistantMessage("", { stopReason: "error", errorMessage })), undefined, errorMessage);
  }
  assert.equal(
    recoveryReason(fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 {\"code\":\"1261\",\"message\":\"提示词过长，已达到上下文限额。\"}" })),
    "unknown-error",
  );
  assert.equal(
    recoveryReason(fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 {\"status_code\":1310,\"message\":\"locked\"}" })),
    "stream-error",
  );
});

test("uses an installed pi-usage reset time before falling back to polling", async (t) => {
  const service = readyReset();
  const h = await createHarness({ before: service.factory });
  t.after(h.cleanup);
  const clock = fakeClock(t);
  h.setResponses([fauxAssistantMessage("partial plan", { stopReason: "error", errorMessage: GLM_ERROR }), fauxAssistantMessage("done")]);
  const run = h.session.prompt("Finish the task");
  await until(() => service.calls() === 1 && clock.pending() > 0);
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

test("queryUsageReset swallows an emit failure", async () => {
  const pi = { events: { emit() { throw new Error("emit failed"); }, on() { return () => {}; } } } as unknown as Pick<ExtensionAPI, "events">;
  const ctx = {
    sessionManager: { getSessionId: () => "session" },
    model: { id: "test", provider: "fixture" },
  } as unknown as ExtensionContext;
  assert.equal(await queryUsageReset(pi, ctx, new AbortController().signal), undefined);
});

test("falls back to polling when pi-usage is unavailable or rejects", async (t) => {
  for (const mode of ["unavailable", "reject"] as const) {
    const service = usageService((request) => {
      if (mode === "unavailable") request.respond({ status: "unavailable", providerId: "zai", reason: "unsupported" });
      else request.respond(Promise.reject(new Error("boom")));
    });
    const h = await createHarness({ before: service.factory });
    t.after(h.cleanup);
    const clock = fakeClock(t);
    h.setResponses([fauxAssistantMessage("partial", { stopReason: "error", errorMessage: GLM_ERROR }), fauxAssistantMessage("done")]);
    const run = h.session.prompt("Finish the task");
    await until(() => service.calls() === 1 && clock.pending() > 0);
    clock.advance(USAGE_POLL_DELAY_MS);
    await run;
    assert.equal(h.requests.length, 2, mode);
    assert.equal(h.continuations().length, 1, mode);
    assert.deepEqual(h.errors, [], mode);
  }
});

test("times out a hung usage query and falls back to polling", async (t) => {
  const service = usageService((request) => { request.respond(new Promise(() => {})); });
  const h = await createHarness({ before: service.factory });
  t.after(h.cleanup);
  const clock = fakeClock(t);
  h.setResponses([fauxAssistantMessage("partial", { stopReason: "error", errorMessage: GLM_ERROR }), fauxAssistantMessage("done")]);
  const run = h.session.prompt("Finish the task");
  await until(() => service.calls() === 1);
  assert.equal(clock.pending(), 1, "only the 15-second query timer is pending before the timeout");
  clock.advance(USAGE_QUERY_TIMEOUT_MS);
  await setImmediate();
  await until(() => clock.pending() > 0);
  clock.advance(USAGE_POLL_DELAY_MS);
  await run;
  assert.equal(h.requests.length, 2);
  assert.equal(h.continuations().length, 1);
  assert.deepEqual(h.errors, []);
});

test("input during a pending usage query cancels recovery", async (t) => {
  const service = usageService((request) => { request.respond(new Promise(() => {})); });
  const h = await createHarness({ before: service.factory });
  t.after(h.cleanup);
  fakeClock(t);
  h.setResponses([fauxAssistantMessage("partial", { stopReason: "error", errorMessage: GLM_ERROR }), fauxAssistantMessage("done")]);
  const run = h.session.prompt("Finish the task");
  await until(() => service.calls() === 1);
  await h.session.prompt("New instruction", { streamingBehavior: "steer" });
  await run;
  assert.equal(h.continuations().length, 0);
  assert.equal(h.requests.length, 2);
  assert.match(allText(h.requests[1]!), /New instruction/);
  assert.deepEqual(h.errors, []);
});

test("disabled recovery does not query pi-usage", async (t) => {
  const service = readyReset();
  const h = await createHarness({ flags: { "continuity-max-resumes": "0" }, before: service.factory });
  t.after(h.cleanup);
  fakeClock(t);
  h.setResponses([fauxAssistantMessage("partial", { stopReason: "error", errorMessage: GLM_ERROR }), fauxAssistantMessage("unused")]);
  await h.session.prompt("Task");
  assert.equal(service.calls(), 0);
  assert.equal(h.requests.length, 1);
  assert.equal(h.continuations().length, 0);
  assert.deepEqual(h.errors, []);
});

test("exhausted resume budget falls back to polling instead of stopping", async (t) => {
  const service = readyReset();
  const h = await createHarness({ flags: { "continuity-max-resumes": "1" }, before: service.factory });
  t.after(h.cleanup);
  const clock = fakeClock(t);
  h.setResponses([
    fauxAssistantMessage("first", { stopReason: "error", errorMessage: GLM_ERROR }),
    fauxAssistantMessage("second", { stopReason: "error", errorMessage: GLM_ERROR }),
    fauxAssistantMessage("done"),
  ]);
  const run = h.session.prompt("Finish the task");
  await until(() => service.calls() === 1 && clock.pending() > 0);
  clock.advance(90 * 60_000 + USAGE_RESET_SLACK_MS);
  await until(() => h.requests.length === 2 && service.calls() === 2 && clock.pending() > 0);
  clock.advance(USAGE_POLL_DELAY_MS);
  await run;
  assert.equal(h.requests.length, 3);
  assert.equal(h.continuations().length, 2);
  assert.deepEqual(h.errors, []);
});
