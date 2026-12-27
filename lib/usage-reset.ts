import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Optional read-only integration with the `pi-usage` extension.
 *
 * The protocol is process-local over `pi.events`: a missing `pi-usage`
 * installation simply offers no service, which we treat as "no reset data".
 * The consumer validates every field it uses and never imports `pi-usage`.
 */
export const USAGE_QUERY_TIMEOUT_MS = 15_000;
export const USAGE_RESET_SLACK_MS = 5_000;
export const MAX_USAGE_RESET_MS = 40 * 24 * 60 * 60 * 1000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isChatQuotaBucket(item: Record<string, unknown>): boolean {
  if (item.unit !== "percent" && item.unit !== "count") return false;
  const id = typeof item.id === "string" ? item.id.toLowerCase() : "";
  const label = typeof item.label === "string" ? item.label.toLowerCase() : "";
  return !id.includes("mcp") && !label.includes("mcp");
}

function exhaustedBucketResetAt(bucket: unknown, now: number): number | undefined {
  const item = asRecord(bucket);
  if (!item || !isChatQuotaBucket(item)) return undefined;
  const resetsAt = finiteNumber(item.resetsAt);
  if (resetsAt === undefined || !Number.isSafeInteger(resetsAt) || resetsAt <= now ||
    resetsAt - now > MAX_USAGE_RESET_MS) return undefined;
  const used = finiteNumber(item.used);
  const limit = finiteNumber(item.limit);
  const remaining = finiteNumber(item.remaining);
  const exhausted = (used !== undefined && limit !== undefined && limit > 0 && used >= limit) ||
    (remaining !== undefined && remaining <= 0);
  return exhausted ? resetsAt : undefined;
}

/**
 * Pick the latest reset among exhausted buckets in a validated usage report.
 * Waiting for the latest exhausted window avoids resuming still-blocked by a
 * second window (for example a five-hour and weekly cap both being full).
 */
export function usageResetAt(result: unknown, now: number): number | undefined {
  const response = asRecord(result);
  if (!response || response.status !== "ready") return undefined;
  const report = asRecord(response.report);
  if (!report || !Array.isArray(report.buckets)) return undefined;
  let latest: number | undefined;
  for (const bucket of report.buckets) {
    const resetAt = exhaustedBucketResetAt(bucket, now);
    if (resetAt !== undefined && (latest === undefined || resetAt > latest)) latest = resetAt;
  }
  return latest;
}

/**
 * Ask a live `pi-usage` service for the current provider's report.
 * Returns undefined when no service is installed, the provider is unsupported,
 * the service is unavailable/timed out, or no exhausted bucket has a reset time.
 */
export function queryUsageReset(
  pi: Pick<ExtensionAPI, "events">,
  ctx: ExtensionContext,
  signal: AbortSignal,
): Promise<number | undefined> {
  const session = ctx.sessionManager;
  const sessionId = session.getSessionId();
  const model = JSON.stringify(ctx.model);
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const controller = new AbortController();
    let open = true;
    let offered = false;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: number | undefined) => {
      if (done) return;
      done = true;
      open = false;
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      resolve(result);
      controller.abort();
    };
    const cancel = () => finish(undefined);
    timer = setTimeout(() => finish(undefined), USAGE_QUERY_TIMEOUT_MS);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      pi.events.emit("usage:query:v1", {
        session, sessionId, refresh: true, signal: controller.signal,
        respond(result: unknown) {
          const accepted = open && !offered && !done;
          if (accepted) offered = true;
          // Observe rejected promises even when the offer is late or duplicated.
          void Promise.resolve(result).then((value) => {
            if (!accepted || done) return;
            try {
              const current = ctx.sessionManager === session && session.getSessionId() === sessionId &&
                JSON.stringify(ctx.model) === model;
              finish(current ? usageResetAt(value, Date.now()) : undefined);
            } catch { finish(undefined); }
          }, () => { if (accepted && !done) finish(undefined); });
          return accepted;
        },
      });
    } catch { finish(undefined); }
    finally { open = false; }
    if (!offered) finish(undefined);
  });
}
