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
const MODEL = { provider: "zai", id: "glm" };
const DAY = 86_400_000;

function ready(buckets: unknown[], providerId = MODEL.provider, now = NOW) {
  return {
    status: "ready", providerId, source: "refresh", expiresAt: now + 60_000,
    report: {
      providerId, providerName: "Fixture", capturedAt: now, source: "fixture",
      semantics: { kind: "consumer-subscription", label: "fixture" }, buckets, metrics: [],
    },
  };
}

function windowBucket(delay: number, fields: Record<string, unknown> = {}) {
  return { id: "five-hour", label: "5-hour window", unit: "percent", remaining: 0, resetsAt: NOW + delay, ...fields };
}
const GLM_ERROR =
  "Error: 429: {\"code\":\"1308\",\"message\":\"已达到 5 小时的使用上限。您的限额将在 2026-10-29 02:54:39 重置。\"}";

type UsageRequest = { providerId: string; signal: AbortSignal; respond: (result: unknown) => boolean };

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
    const now = Date.now();
    const bucket = windowBucket(delayMs, { used: 100, limit: 100, resetsAt: now + delayMs });
    const accepted = request.respond(ready([bucket], request.providerId, now));
    assert.equal(accepted, true);
  });
}

test("picks the latest applicable exhausted window, excluding MCP and spend", () => {
  const reset = (...buckets: unknown[]) => usageResetAt(ready(buckets), NOW, MODEL);
  const first = windowBucket(1000, { used: 100, limit: 100, remaining: undefined });
  const available = windowBucket(9000, { id: "weekly", used: 50, limit: 100, remaining: 50 });
  assert.equal(reset(first, available), NOW + 1000);
  assert.equal(reset(first, windowBucket(2000, { id: "weekly", unit: "count" })), NOW + 2000);
  assert.equal(reset(available, windowBucket(DAY, { id: "mcp-monthly", unit: "count" })), undefined);
  assert.equal(reset(windowBucket(DAY, { unit: "usd" }), windowBucket(DAY, { unit: "currency" })), undefined);
  assert.equal(reset(windowBucket(-1), windowBucket(1, { resetsAt: undefined })), undefined);
  assert.equal(MAX_USAGE_RESET_MS, 30 * DAY);
  assert.equal(reset(windowBucket(30 * DAY)), NOW + 30 * DAY);
  assert.equal(reset(first, windowBucket(30 * DAY + 1)), undefined);
  assert.equal(reset(windowBucket(31 * DAY)), undefined);
});

test("rejects expired, foreign, malformed or non-refresh reports", () => {
  const ok = ready([windowBucket(1000)]);
  for (const value of [
    { status: "unavailable", reason: "unsupported" },
    { status: "ready", report: { buckets: [windowBucket(DAY)] } },
    { ...ok, expiresAt: NOW }, { ...ok, expiresAt: Infinity }, { ...ok, source: "cache" },
    ready(ok.report.buckets, "other"), { ...ok, providerId: "other" },
    { ...ok, report: { ...ok.report, providerId: "other" } },
    { ...ok, report: { ...ok.report, semantics: undefined } },
    { ...ok, report: { ...ok.report, metrics: [{ id: "a", label: "a", value: NaN }] } },
    { ...ok, report: { ...ok.report, buckets: "bad" } },
    ready([windowBucket(DAY, { id: undefined })]), ready([windowBucket(DAY, { label: null })]),
    ready([windowBucket(DAY, { used: NaN })]), ready([windowBucket(DAY, { modelKeys: [42] })]),
  ]) assert.equal(usageResetAt(value, NOW, MODEL), undefined);
});

test("separates default Codex and Spark quotas before checking exhaustion", () => {
  const provider = "openai-codex";
  const model = { provider, id: "gpt-5.4" };
  const spark = { provider, id: "gpt-5.3-codex-spark" };
  const plan = windowBucket(300_000, { groupId: "codex", modelKeys: ["codex", "Codex"] });
  const extra = windowBucket(7 * DAY, { groupId: "codex-spark", modelKeys: ["codex-spark", "Spark"] });
  const result = ready([extra, plan], provider);
  assert.equal(usageResetAt(result, NOW, model), NOW + 300_000);
  assert.equal(usageResetAt(result, NOW, spark), NOW + 7 * DAY);
  assert.equal(usageResetAt(ready([{ ...extra, remaining: 1 }, plan], provider), NOW, spark), undefined);
  assert.equal(usageResetAt(ready([extra], provider), NOW, model), undefined);
});

test("unmatched or ambiguous groups cannot set the model's wait", () => {
  const group = windowBucket(DAY, { groupId: "one", modelKeys: ["glm"] });
  assert.equal(usageResetAt(ready([group, windowBucket(7 * DAY, { modelKeys: ["other"] })]), NOW, MODEL), NOW + DAY);
  assert.equal(usageResetAt(ready([group, { ...group, groupId: "two" }]), NOW, MODEL), undefined);
  const sibling = { ...group, modelKeys: ["other"], resetsAt: NOW + 7 * DAY };
  assert.equal(usageResetAt(ready([group, sibling]), NOW, MODEL), NOW + DAY);
  assert.equal(usageResetAt(ready([windowBucket(DAY, { groupId: "unknown" })]), NOW, MODEL), undefined);
});

test("classifies provider quota errors without numeric guidance", () => {
  for (const errorMessage of [
    GLM_ERROR,
    '429 {"error":{"code":"1316","message":"已达到 5 小时使用上限。主账号余额不足，无法使用超额按量付费。您的限额将在 2026-12-31 23:00:00 重置。"}}',
    '429 {"error":{"code":"1317","message":"已达到 7 天使用上限。主账号余额不足，无法使用超额按量付费。您的限额将在 2026-12-31 23:00:00 重置。"}}',
    "403 Forbidden: weekly usage limit has been reached.",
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
    '403 Forbidden: {"error":{"type":"access_denied","message":"This API key cannot access usage_limits"}}',
    "403 Forbidden: missing scope usage_limits:read",
    "403 Forbidden: access denied; weekly usage limit reached",
    "403 Forbidden: usage limit policy; retry in 10 minutes",
    '403 Forbidden: {"code":1308,"message":"blocked"}',
    '429 {"code":"1113","message":"您的账户已欠费，请充值后重试"}',
    '429 {"code":"1308","message":"余额不足"}',
    '429 {"code":"1113","message":"No resource package"}',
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

const limited = () => fauxAssistantMessage("partial", { stopReason: "error", errorMessage: GLM_ERROR });

for (const mode of ["flag", "command", "foreign", "over-cap"] as const) {
  test(`usage lookup: ${mode} falls back to normal polling`, async (t) => {
    const service = mode === "foreign" ? usageService((request) => {
      request.respond(ready([windowBucket(DAY, { resetsAt: Date.now() + DAY })], "another-provider", Date.now()));
    }) : readyReset(mode === "over-cap" ? MAX_USAGE_RESET_MS + 1 : DAY);
    const flags = mode === "flag" ? { "continuity-usage-lookup": "false" } : undefined;
    const h = await createHarness({ flags, before: service.factory });
    t.after(h.cleanup);
    if (mode === "command") await h.session.prompt("/pi-continuity usage off");
    const clock = fakeClock(t);
    h.setResponses([limited(), fauxAssistantMessage("done")]);
    const run = h.session.prompt("Task");
    await until(() => clock.pending() > 0);
    assert.equal(service.calls(), mode === "command" || mode === "flag" ? 0 : 1);
    clock.advance(USAGE_POLL_DELAY_MS - 1);
    await setImmediate();
    assert.equal(h.requests.length, 1);
    clock.advance(1);
    await run;
    assert.equal(h.requests.length, 2);
    assert.equal(h.continuations().length, 1);
    assert.deepEqual(h.errors, []);
  });
}

test("usage on restores lookup independently; slack cannot extend a 30-day wait", async (t) => {
  const service = readyReset(MAX_USAGE_RESET_MS);
  const h = await createHarness({ flags: { "continuity-usage-lookup": "false" }, before: service.factory });
  t.after(h.cleanup);
  await h.session.prompt("/pi-continuity usage on");
  const clock = fakeClock(t);
  h.setResponses([limited(), fauxAssistantMessage("done")]);
  const run = h.session.prompt("Task");
  await until(() => service.calls() === 1 && clock.pending() > 0);
  clock.advance(30 * DAY - 1);
  await setImmediate();
  assert.equal(h.requests.length, 1);
  clock.advance(1);
  await run;
  assert.equal(h.requests.length, 2);
  assert.equal(clock.pending(), 0);
  assert.deepEqual(h.errors, []);
});

for (const phase of ["query", "wait"] as const) {
  for (const action of ["change model", "disable lookup"] as const) {
    test(`${action} cancels the usage ${phase} without polling or resuming`, async (t) => {
      let signal: AbortSignal | undefined;
      const service = phase === "wait" ? readyReset(DAY) : usageService((request) => {
        signal = request.signal;
        request.respond(new Promise(() => {}));
      });
      const h = await createHarness({ before: service.factory });
      t.after(h.cleanup);
      const clock = fakeClock(t);
      h.setResponses([limited(), fauxAssistantMessage("unused")]);
      const run = h.session.prompt("Task");
      await until(() => service.calls() === 1 && clock.pending() > 0);
      if (action === "change model") await h.session.setModel({ ...h.faux.getModel(), id: "another-model" });
      else await h.session.prompt("/pi-continuity usage off");
      await run;
      if (phase === "query") assert.equal(signal?.aborted, true);
      assert.equal(clock.pending(), 0);
      assert.equal(h.requests.length, 1);
      assert.equal(h.continuations().length, 0);
      assert.deepEqual(h.errors, []);
    });
  }
}

test("a model changed before turn_end cannot inherit the failed model's reset", async (t) => {
  const service = readyReset();
  const h = await createHarness({ before: service.factory });
  t.after(h.cleanup);
  const clock = fakeClock(t);
  h.setResponses([async () => {
    await h.session.setModel({ ...h.faux.getModel(), id: "another-model" });
    return limited();
  }]);
  await h.session.prompt("Task");
  assert.equal(service.calls(), 0);
  assert.equal(clock.pending(), 0);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.errors, []);
});

test("a stale-context service reply does not schedule a poll", async (t) => {
  const service = usageService((request) => request.respond({ status: "unavailable", reason: "stale-context" }));
  const h = await createHarness({ before: service.factory });
  t.after(h.cleanup);
  const clock = fakeClock(t);
  h.setResponses([limited()]);
  await h.session.prompt("Task");
  assert.equal(service.calls(), 1);
  assert.equal(clock.pending(), 0);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.errors, []);
});

test("invalid usage lookup flags fail closed", async (t) => {
  const service = readyReset();
  const h = await createHarness({ flags: { "continuity-usage-lookup": "maybe" }, before: service.factory });
  t.after(h.cleanup);
  fakeClock(t);
  h.setResponses([limited()]);
  await h.session.prompt("/pi-continuity usage on");
  await h.session.prompt("Task");
  assert.equal(service.calls(), 0);
  assert.equal(h.requests.length, 1);
  assert.match(h.errors[0]!, /continuity-usage-lookup/);
});

test("neither permission failures nor explicit cooldowns trigger a usage refresh", async (t) => {
  const service = readyReset();
  const h = await createHarness({ before: service.factory });
  t.after(h.cleanup);
  const clock = fakeClock(t);
  h.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "403 Forbidden: missing scope usage_limits:read" }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "usage limit reached; retry in 20s" }),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("First task");
  assert.equal(clock.pending(), 0);
  assert.equal(h.requests.length, 1);
  const run = h.session.prompt("Second task");
  await until(() => clock.pending() > 0);
  clock.advance(20_000);
  await run;
  assert.equal(service.calls(), 0);
  assert.equal(h.requests.length, 3);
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
  await until(() => h.requests.length === 2 && clock.pending() > 0);
  assert.equal(service.calls(), 1, "do not request a refresh when its result cannot be used");
  clock.advance(USAGE_POLL_DELAY_MS);
  await run;
  assert.equal(h.requests.length, 3);
  assert.equal(h.continuations().length, 2);
  assert.deepEqual(h.errors, []);
});
