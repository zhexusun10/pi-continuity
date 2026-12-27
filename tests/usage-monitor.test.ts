import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { MAX_USAGE_RESET_MS, USAGE_RESET_SLACK_MS } from "../lib/usage-reset.ts";
import { fakeClock, until } from "./clock.ts";
import { allText, createHarness } from "./harness.ts";
import { DAY, ready, usageService, type UsageRequest } from "./usage-service.ts";

const MIN = 60_000;
const blocked = (resetsAt: number, id = "weekly") => ({ id, label: id, remaining: 0, unit: "count", resetsAt });
const open = (id = "weekly") => ({ id, label: id, remaining: 100, unit: "count" });
const report = (req: UsageRequest, ...buckets: unknown[]) => ({
  ...ready(buckets, req.providerId, Date.now()), source: req.refresh ? "refresh" : "cache",
});

async function start(
  t: TestContext, reply: (req: UsageRequest, call: number, startAt: number) => unknown,
  flags: Record<string, string> = {},
) {
  let startAt = 0;
  const reads: boolean[] = [];
  const service = usageService((req, call) => {
    reads.push(req.refresh);
    req.respond(reply(req, call, startAt));
    // A real usage refresh can itself publish a change during dispatch.
    if (req.refresh) service.notify();
  });
  const h = await createHarness({ before: service.factory, flags });
  t.after(h.cleanup);
  const clock = fakeClock(t);
  startAt = Date.now();
  h.setResponses([
    fauxAssistantMessage("PRIVATE PARTIAL", { stopReason: "error", errorMessage: "usage limit reached" }),
    fauxAssistantMessage("done"),
  ]);
  const run = h.session.prompt("Task");
  await until(() => service.calls() === 1 && clock.pending() > 0);
  async function advance(ms: number) {
    clock.advance(ms);
    await setImmediate();
  }
  return { ...h, clock, advance, service, reads, run };
}

test("a weekly forecast ends after one hour when a refresh confirms a refill", async (t) => {
  const h = await start(t, (req, call, at) => report(req, call < 7 ? blocked(at + 7 * DAY) : open()), {
    "continuity-max-resumes": "1", "continuity-usage-poll-hours": "0",
  });
  for (let i = 1; i <= 6; i++) {
    await h.advance(10 * MIN - 1);
    assert.equal(h.service.calls(), i);
    assert.equal(h.requests.length, 1);
    assert.equal(h.continuations().length, 0);
    await h.advance(1);
  }
  await h.run;
  assert.deepEqual(h.reads, Array<boolean>(7).fill(true));
  assert.equal(h.requests.length, 2);
  assert.equal(h.continuations().length, 1);
  assert.doesNotMatch(allText(h.requests[1]!), /PRIVATE PARTIAL/);
  assert.equal(h.clock.pending(), 0);
  assert.deepEqual(h.errors, []);
});

test("missing, unknown, stale or unrelated windows never prove an early refill", async (t) => {
  const h = await start(t, (req, call, at) => {
    const short = open("five-hour");
    switch (call) {
      case 1: return report(req, blocked(at + DAY, "five-hour"), blocked(at + 7 * DAY));
      case 2: return report(req, short, blocked(at + 7 * DAY));
      case 3: return report(req, short);
      case 4: return report(req, short, { ...open(), remaining: undefined });
      case 5: return report(req, short, { ...open(), modelKeys: ["different-model"] });
      case 6: return report(req, short, { ...open(), remaining: 0, resetsAt: undefined });
      case 7: return { ...report(req, short, open()), expiresAt: Date.now() };
      case 8: return report(req, short, { ...open(), groupId: "unrelated" });
      case 9: return { ...report(req, short, open()), providerId: "different" };
      case 10: return { ...report(req, short, open()), report: ready([short, open()], req.providerId, at).report };
      default: return report(req, short, { ...open(), used: 1, limit: 100, remaining: undefined },
        blocked(at + DAY, "mcp-monthly"), { ...blocked(at + DAY, "spend"), unit: "usd" });
    }
  }, { "continuity-usage-poll-minutes": "2.5" });
  for (let i = 1; i <= 10; i++) {
    assert.equal(h.requests.length, 1);
    assert.equal(h.service.calls(), i);
    await h.advance(2.5 * MIN);
  }
  await h.run;
  assert.equal(h.requests.length, 2);
  assert.equal(h.continuations().length, 1);
  assert.deepEqual(h.errors, []);
});

test("a newly observed blocker cannot disappear from the next report to release a wait", async (t) => {
  const h = await start(t, (req, call, at) => {
    if (call === 1) return report(req, blocked(at + DAY));
    if (call === 2) return report(req, open(), { ...open("monthly"), remaining: 0 });
    if (call === 3) return report(req, open());
    return report(req, open(), open("monthly"));
  });
  await h.advance(10 * MIN);
  await h.advance(10 * MIN);
  assert.equal(h.requests.length, 1);
  await h.advance(10 * MIN);
  await h.run;
  assert.equal(h.requests.length, 2);
});

test("a forecast can move later or earlier; failed rechecks retain the new deadline", async (t) => {
  const h = await start(t, (req, call, at) => {
    switch (call) {
      case 1: return report(req, blocked(at + 15 * MIN));
      case 2: return report(req, blocked(at + DAY));
      case 3: return report(req, blocked(at + 45 * MIN));
      case 4: return Promise.reject(new Error("read error"));
      default: return { status: "unavailable", reason: "query-failed" };
    }
  });
  for (let i = 1; i <= 4; i++) await h.advance(10 * MIN);
  await h.advance(5 * MIN + USAGE_RESET_SLACK_MS - 1);
  assert.equal(h.requests.length, 1);
  assert.equal(h.service.calls(), 5);
  await h.advance(1);
  await h.run;
  assert.equal(h.requests.length, 2);
  assert.deepEqual(h.errors, []);
});

test("a stale context during a refresh cancels the monitor instead of retrying", async (t) => {
  const h = await start(t, (req, call, at) => call === 1
    ? report(req, blocked(at + DAY))
    : { status: "unavailable", providerId: req.providerId, reason: "stale-context" });
  await h.advance(10 * MIN);
  await h.run;
  h.service.notify();
  await h.advance(DAY);
  assert.equal(h.service.calls(), 2);
  assert.equal(h.requests.length, 1);
  assert.equal(h.clock.pending(), 0);
});

test("a hanging recheck is aborted by the existing reset deadline", async (t) => {
  let signal: AbortSignal | undefined;
  const h = await start(t, (req, call, at) => {
    if (call === 1) return report(req, blocked(at + 10 * MIN + 1000));
    signal = req.signal;
    return new Promise(() => {});
  });
  await h.advance(10 * MIN);
  assert.equal(signal?.aborted, false);
  await h.advance(1000 + USAGE_RESET_SLACK_MS);
  await h.run;
  assert.equal(signal?.aborted, true);
  assert.equal(h.requests.length, 2);
  assert.equal(h.clock.pending(), 0);
});

test("a moving reset cannot extend the original 30-day horizon or force a known-blocked retry", async (t) => {
  const h = await start(t, (req) => report(req, blocked(Date.now() + MAX_USAGE_RESET_MS)), {
    "continuity-usage-poll-minutes": String(10 * DAY / MIN),
  });
  for (let i = 0; i < 3; i++) await h.advance(10 * DAY);
  await h.run;
  assert.equal(h.service.calls(), 3);
  assert.equal(h.requests.length, 1);
  assert.equal(h.continuations().length, 0);
  assert.equal(h.clock.pending(), 0);
});

test("scoped change hints coalesce and only read cache; cache misses do not delay refresh", async (t) => {
  const h = await start(t, (req, call, at) => {
    if (!req.refresh) return { status: "unavailable", reason: "cache-miss" };
    return report(req, call === 1 ? blocked(at + DAY) : open());
  });
  await h.advance(MIN);
  for (const wrong of [{ session: {} }, { sessionId: "other" }, { providerId: "other" }, { reason: "invalidated" }]) {
    h.service.notify(wrong);
  }
  await setImmediate();
  assert.deepEqual(h.reads, [true]);
  h.service.notify();
  h.service.notify();
  await setImmediate();
  h.service.notify();
  await setImmediate();
  assert.deepEqual(h.reads, [true, false]);
  assert.equal(h.requests.length, 1);
  await h.advance(9 * MIN);
  await h.run;
  assert.deepEqual(h.reads, [true, false, true]);
  h.service.notify();
  await h.advance(DAY);
  assert.equal(h.service.calls(), 3);
  assert.equal(h.clock.pending(), 0);
});

test("a change hint needs fresh cache evidence before early recovery", async (t) => {
  const h = await start(t, (req, call, at) => report(req, call === 1 ? blocked(at + DAY) : open()));
  await h.advance(MIN);
  h.service.notify();
  await h.run;
  assert.deepEqual(h.reads, [true, false]);
  assert.equal(h.requests.length, 2);
  assert.equal(h.clock.pending(), 0);
});

for (const action of ["usage off", "off", "change model", "abort", "new input"] as const) {
  test(`${action} cancels a pending recheck without falling back to a poll`, async (t) => {
    let signal: AbortSignal | undefined;
    const h = await start(t, (req, call, at) => {
      if (call === 1) return report(req, blocked(at + DAY));
      signal = req.signal;
      return new Promise(() => {});
    });
    await h.advance(10 * MIN);
    assert.equal(signal?.aborted, false);
    if (action === "abort") await h.session.abort();
    else if (action === "change model") await h.session.setModel({ ...h.faux.getModel(), id: "different" });
    else if (action === "new input") await h.session.steer("New task");
    else await h.session.prompt(`/pi-continuity ${action}`);
    await h.run;
    assert.equal(signal?.aborted, true);
    assert.equal(h.clock.pending(), 0);
    assert.equal(h.requests.length, action === "new input" ? 2 : 1);
    if (action === "new input") assert.match(allText(h.requests[1]!), /New task/);
    assert.equal(h.continuations().length, 0);
    assert.deepEqual(h.errors, []);
  });
}
