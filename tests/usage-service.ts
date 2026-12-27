import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";

export const NOW = 1_000_000;
export const MODEL = { provider: "zai", id: "glm" };
export const DAY = 86_400_000;

export function ready(buckets: unknown[], providerId = MODEL.provider, now = NOW) {
  return {
    status: "ready", providerId, source: "refresh", expiresAt: now + 60_000,
    report: {
      providerId, providerName: "Fixture", capturedAt: now, source: "fixture",
      semantics: { kind: "consumer-subscription", label: "fixture" }, buckets, metrics: [],
    },
  };
}

export function windowBucket(delay: number, fields: Record<string, unknown> = {}) {
  return { id: "five-hour", label: "5-hour window", unit: "percent", remaining: 0, resetsAt: NOW + delay, ...fields };
}

export interface UsageRequest {
  session: unknown;
  sessionId: string;
  providerId: string;
  signal: AbortSignal;
  refresh: boolean;
  respond: (result: unknown) => boolean;
}

export function usageService(handler: (request: UsageRequest, call: number) => void) {
  let calls = 0;
  let bus: ExtensionAPI["events"] | undefined;
  let request: UsageRequest | undefined;
  const factory: ExtensionFactory = (pi) => {
    bus = pi.events;
    pi.events.on("usage:query:v1", (raw) => {
      request = raw as UsageRequest;
      handler(request, ++calls);
    });
  };
  function notify(fields: Record<string, unknown> = {}) {
    if (!request) throw new Error("No usage request yet");
    const { session, sessionId, providerId } = request;
    bus?.emit("usage:changed:v1", { session, sessionId, providerId, reason: "updated", changedAt: Date.now(), ...fields });
  }
  return { factory, calls: () => calls, notify };
}
