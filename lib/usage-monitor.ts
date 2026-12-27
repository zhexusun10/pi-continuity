import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { waitForBackoff } from "./continuity.ts";
import { MAX_USAGE_RESET_MS, queryUsageReset, USAGE_RESET_SLACK_MS, type UsageResetResult } from "./usage-reset.ts";

interface MonitorOptions {
  intervalMs: number;
  signal: AbortSignal;
  shouldStop: () => boolean;
  onDeadline: (retryAt: number) => void;
}

type WaitResult = "fallback" | "cancelled" | "available" | "due" | "expired";

/** Monitor only a known reset. Never submit a model turn to probe availability. */
export async function monitorUsageReset(
  pi: Pick<ExtensionAPI, "events">, ctx: ExtensionContext, options: MonitorOptions,
): Promise<WaitResult> {
  const { signal, shouldStop, intervalMs } = options;
  const session = ctx.sessionManager;
  const sessionId = session.getSessionId();
  const provider = ctx.model?.provider;
  const modelId = ctx.model?.id;
  const stopped = () => signal.aborted || shouldStop() || session !== ctx.sessionManager ||
    sessionId !== session.getSessionId() || provider !== ctx.model?.provider || modelId !== ctx.model?.id;

  async function read(source: "refresh" | "cache", timeoutMs?: number): Promise<UsageResetResult> {
    try {
      return await queryUsageReset(pi, ctx, signal, source, timeoutMs);
    } catch {
      return undefined;
    }
  }

  if (stopped() || !Number.isSafeInteger(intervalMs) || intervalMs <= 0) return "cancelled";
  const initial = await read("refresh");
  if (stopped() || initial === "stale-context") return "cancelled";
  const start = Date.now();
  if (!initial?.resetAt || initial.resetAt <= start || initial.resetAt - start > MAX_USAGE_RESET_MS) return "fallback";

  const hardStop = start + MAX_USAGE_RESET_MS;
  let resetAt = initial.resetAt;
  let retryAt = Math.min(hardStop, resetAt + USAGE_RESET_SLACK_MS);
  let refreshAt = start + intervalMs;
  let capturedAt = initial.capturedAt;
  const windows = new Set(initial.windows);
  let cacheChecked = false;
  let wake: AbortController | undefined;

  // An update is only a hint. Accept one cache-only wake per interval, never
  // wake from our own in-flight refresh, and never postpone the next refresh.
  const unsubscribe = pi.events.on("usage:changed:v1", (value) => {
    if (!wake || !value || typeof value !== "object") return;
    const event = value as Record<string, unknown>;
    if (event.session === session && event.sessionId === sessionId && event.providerId === provider &&
      event.reason === "updated" && Number.isSafeInteger(event.changedAt)) wake.abort();
  });
  try {
    options.onDeadline(retryAt);
    while (!stopped()) {
      const now = Date.now();
      if (now >= retryAt) return resetAt > hardStop ? "expired" : "due";
      // Once the advertised time arrives, finish the short safety margin
      // rather than requesting a new forecast during the reset itself.
      const nextAt = now < resetAt && refreshAt < resetAt ? Math.min(refreshAt, retryAt) : retryAt;
      if (nextAt > now) {
        wake = !cacheChecked && now < resetAt ? new AbortController() : undefined;
        const waitSignal = wake ? AbortSignal.any([signal, wake.signal]) : signal;
        const elapsed = await waitForBackoff(nextAt - now, waitSignal, shouldStop);
        const notified = wake?.signal.aborted;
        wake = undefined;
        if ((!elapsed && !notified) || stopped()) return "cancelled";
      }

      const checkAt = Date.now();
      if (checkAt >= resetAt || checkAt >= retryAt) continue;
      const refresh = checkAt >= refreshAt;
      const deadline = refresh ? retryAt : Math.min(refreshAt, retryAt);
      const next = await read(refresh ? "refresh" : "cache", deadline - checkAt);
      if (stopped() || next === "stale-context") return "cancelled";
      if (refresh) refreshAt = Date.now() + intervalMs;
      cacheChecked = !refresh;

      // No answer, partial reports and stale snapshots keep the last deadline.
      // A different quota group becoming available cannot release this wait.
      if (!next || next.capturedAt <= capturedAt) continue;
      capturedAt = next.capturedAt;
      for (const key of next.windows) windows.add(key);
      if (!next.complete || next.windows.size !== windows.size) continue;
      if (next.resetAt === undefined) return "available";
      resetAt = next.resetAt;
      const updated = Math.min(hardStop, resetAt + USAGE_RESET_SLACK_MS);
      if (updated !== retryAt) {
        retryAt = updated;
        options.onDeadline(retryAt);
      }
    }
    return "cancelled";
  } finally {
    unsubscribe();
  }
}
