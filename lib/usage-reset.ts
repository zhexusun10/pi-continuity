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
export const MAX_USAGE_RESET_MS = 30 * 24 * 60 * 60 * 1000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

type UsageModel = { provider: string; id: string; name?: string };
type Bucket = {
  id: string;
  label: string;
  unit: string;
  groupId?: string;
  groupLabel?: string;
  modelKeys?: string[];
  used?: number;
  limit?: number;
  remaining?: number;
  resetsAt?: number;
};

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function validUnit(value: unknown): boolean {
  return value === "percent" || value === "count" || value === "usd" || value === "currency";
}

function validMetric(value: unknown): boolean {
  const item = asRecord(value);
  return !!item && typeof item.id === "string" && typeof item.label === "string" &&
    (typeof item.value === "string" || Number.isFinite(item.value)) &&
    (item.unit === undefined || validUnit(item.unit)) &&
    (item.currency === undefined || typeof item.currency === "string");
}

function validBucket(value: unknown): value is Bucket {
  const item = asRecord(value);
  return !!item && typeof item.id === "string" && !!item.id && typeof item.label === "string" &&
    validUnit(item.unit) && (item.modelKeys === undefined || strings(item.modelKeys)) &&
    [item.groupId, item.groupLabel, item.period].every((v) => v === undefined || typeof v === "string") &&
    [item.used, item.limit, item.remaining].every((v) => v === undefined || Number.isFinite(v)) &&
    (item.windowMinutes === undefined || (typeof item.windowMinutes === "number" &&
      Number.isFinite(item.windowMinutes) && item.windowMinutes > 0)) &&
    (item.resetsAt === undefined || Number.isSafeInteger(item.resetsAt));
}

// The bus can have other listeners. Do not trust even a "ready" offer until it
// matches the refresh request and the v1 envelope, including the nested report.
function validatedBuckets(value: unknown, now: number, provider: string): Bucket[] | undefined {
  const response = asRecord(value);
  if (!response || response.status !== "ready" || response.source !== "refresh" ||
    response.providerId !== provider || typeof response.expiresAt !== "number" ||
    !Number.isSafeInteger(response.expiresAt) || response.expiresAt <= now) return undefined;
  const report = asRecord(response.report);
  const semantics = asRecord(report?.semantics);
  if (!report || report.providerId !== provider || typeof report.providerName !== "string" ||
    typeof report.source !== "string" || typeof report.capturedAt !== "number" ||
    !Number.isSafeInteger(report.capturedAt) || report.capturedAt > now ||
    !semantics || typeof semantics.label !== "string" ||
    !["consumer-subscription", "api-key", "project"].some((kind) => kind === semantics.kind) ||
    (report.accountLabel !== undefined && typeof report.accountLabel !== "string") ||
    (report.notes !== undefined && !strings(report.notes)) ||
    !Array.isArray(report.metrics) || !report.metrics.every(validMetric) ||
    !Array.isArray(report.buckets) || !report.buckets.every(validBucket)) return undefined;
  return report.buckets;
}

function modelKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** Match groups before checking exhaustion: a full sibling model must not
 * supply a reset even when the current model has no exhausted window. */
function modelBuckets(buckets: Bucket[], model: UsageModel): Bucket[] {
  const chat = buckets.filter((b) => (b.unit === "percent" || b.unit === "count") &&
    ![b.id, b.label, b.groupId, b.groupLabel, ...b.modelKeys ?? []].some((key) => key && /mcp/i.test(key)));
  const keys = [model.id, model.name ?? ""].map(modelKey).filter(Boolean);
  const codex = model.provider === "openai-codex";
  const variants = codex ? keys.flatMap((key) => {
    const suffix = /(?:^|-)codex-(.+)$/.exec(key)?.[1];
    return suffix ? [suffix, "codex-" + suffix] : [];
  }) : [];
  const exact = new Set<string>();
  const variant = new Set<string>();
  const shared: Bucket[] = [];
  for (const bucket of chat) {
    const names = bucket.modelKeys?.length ? bucket.modelKeys : [bucket.groupId, bucket.groupLabel];
    const identifiers = names.filter((v): v is string => !!v).map(modelKey);
    const matches = identifiers.some((id) => keys.includes(id));
    if (!bucket.groupId) {
      if (matches || (!bucket.groupLabel && bucket.modelKeys === undefined)) shared.push(bucket);
    } else if (matches) exact.add(bucket.groupId);
    else if (identifiers.some((id) => variants.includes(id))) variant.add(bucket.groupId);
  }
  const candidates = exact.size ? exact : variant;
  if (candidates.size > 1) return [];
  // pi-usage 0.73.0 uses "codex" for the default plan, and independent
  // group IDs for additional_rate_limits. Never guess the first group.
  const [group] = candidates;
  const selected = group ?? (codex && variants.length === 0 ? "codex" : undefined);
  if (!selected) return shared;
  const matched = chat.filter((b) => b.groupId === selected && (!b.modelKeys?.length ||
    b.modelKeys.some((key) => {
      const id = modelKey(key);
      return keys.includes(id) || variants.includes(id) || (codex && selected === "codex" && id === "codex");
    })));
  return [...shared, ...matched];
}

export function usageResetAt(result: unknown, now: number, model: UsageModel): number | undefined {
  const buckets = validatedBuckets(result, now, model.provider);
  if (!buckets) return undefined;
  let latest: number | undefined;
  for (const bucket of modelBuckets(buckets, model)) {
    const { used, limit, remaining, resetsAt } = bucket;
    if (resetsAt === undefined || resetsAt <= now) continue;
    if ((used !== undefined && limit !== undefined && limit > 0 && used >= limit) ||
      (remaining !== undefined && remaining <= 0)) latest = Math.max(latest ?? 0, resetsAt);
  }
  // Do not pick a shorter window when a later applicable reset exceeds the cap.
  return latest !== undefined && latest - now <= MAX_USAGE_RESET_MS ? latest : undefined;
}

export type UsageResetResult = number | "stale-context" | undefined;

/**
 * Ask a live `pi-usage` service for the current provider's report.
 * Returns undefined when no service is installed, the provider is unsupported,
 * the service is unavailable/timed out, or no exhausted bucket has a reset time.
 */
export function queryUsageReset(
  pi: Pick<ExtensionAPI, "events">,
  ctx: ExtensionContext,
  signal: AbortSignal,
): Promise<UsageResetResult> {
  if (signal.aborted) return Promise.resolve(undefined);
  const session = ctx.sessionManager;
  const sessionId = session.getSessionId();
  const model = ctx.model;
  if (!model) return Promise.resolve(undefined);
  const snapshot = JSON.stringify(model);
  return new Promise((resolve) => {
    const controller = new AbortController();
    let open = true;
    let offered = false;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: UsageResetResult) => {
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
        session, sessionId, providerId: model.provider, refresh: true, signal: controller.signal,
        respond(result: unknown) {
          const accepted = open && !offered && !done;
          if (accepted) offered = true;
          // Observe rejected promises even when the offer is late or duplicated.
          void Promise.resolve(result).then((value) => {
            if (!accepted || done) return;
            try {
              const current = ctx.sessionManager === session && session.getSessionId() === sessionId &&
                JSON.stringify(ctx.model) === snapshot;
              const reply = asRecord(value);
              if (!current || (reply?.status === "unavailable" && reply.reason === "stale-context")) {
                return finish("stale-context");
              }
              finish(usageResetAt(value, Date.now(), model));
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
