// Request-scoped metric recording (spec 16). Samples accumulate in a
// MetricsRecorder while a request is handled; the HTTP layer then makes
// exactly ONE Metrics actor call per request (recordMetrics), after the
// response is ready and never awaited by the caller — recording must never
// delay or fail a response. A failed record is logged, never thrown.
//
// The runtime types offer no waitUntil (checked: @telnyx/edge-runtime
// 0.16.2 has no such API and the fetch handler's types are (req, env)), so
// recording is a fire-and-forget promise with a .catch that logs; the
// platform may freeze the container before the flush lands, the same
// accepted trade-off as the flags background refresh.
//
// Names (kind:name): webhook:variables, mcp:<tool>, mcp:unauthorized,
// dep:kv, dep:actor.
//
// An error is: an exception, a 5xx, internal_error, flags_unavailable,
// no_conversation, or a degraded webhook. Business refusals (not_verified,
// not_reschedulable, wrong postcode, ...) are NOT errors; they count as
// refused. verify_caller's "no" (unknown parcel or wrong postcode — the
// reply is the same) and "locked" (too many attempts) are business
// refusals.

import type { MetricsReport } from "./actors/metrics.ts";
import { logLine, errorMessage } from "./log.ts";

export interface MetricSample {
  name: string; // "webhook:variables", "mcp:<tool>", "mcp:unauthorized", "dep:kv", "dep:actor"
  ms: number; // latency of the sampled operation, for the histogram
  error: boolean;
  refused: boolean;
}

export interface MetricsClient {
  record(samples: MetricSample[], now: number): Promise<{ recorded: true }>;
  snapshot(now: number): Promise<MetricsReport>;
}

// Accumulates samples for one HTTP request; the HTTP layer owns it.
export class MetricsRecorder {
  private readonly samples: MetricSample[] = [];

  add(sample: MetricSample): void {
    try {
      this.samples.push(sample);
    } catch {
      // never let recording break a response
    }
  }

  snapshot(): MetricSample[] {
    return [...this.samples];
  }
}

// The one Metrics actor call per request. Fire-and-forget: the caller does
// not await it, and a failure is logged as metrics_record_failed, never
// thrown into the request path.
export function recordMetrics(
  client: MetricsClient,
  samples: MetricSample[],
  requestId: string,
  now: number,
): void {
  if (samples.length === 0) return;
  const startedAt = Date.now();
  void client.record(samples, now).then(
    () => {
      logLine("info", "metrics_record", {
        request_id: requestId,
        trace_id: null,
        outcome: "ok",
        samples: samples.length,
        duration_ms: Date.now() - startedAt,
      });
    },
    (err: unknown) => {
      logLine("error", "metrics_record_failed", {
        request_id: requestId,
        trace_id: null,
        outcome: "error",
        samples: samples.length,
        duration_ms: Date.now() - startedAt,
        error: errorMessage(err),
      });
    },
  );
}

// Spec 16 error kinds, at the tool level: an exception is converted to
// internal_error before this runs (src/mcp.ts), so error covers
// internal_error, flags_unavailable and no_conversation; every other
// ok:false reason is a business refusal.
export function classifyToolResult(result: {
  ok: boolean;
  reason?: string;
  verified?: unknown;
}): { error: boolean; refused: boolean } {
  if (result.ok) {
    // verify_caller answers ok:true with verified:"no" (unknown parcel or
    // wrong postcode — the business refusals) or "locked".
    const refused = result.verified === "no" || result.verified === "locked";
    return { error: false, refused };
  }
  const error =
    result.reason === "internal_error" ||
    result.reason === "flags_unavailable" ||
    result.reason === "no_conversation";
  return { error, refused: !error };
}
