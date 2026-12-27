// Span recording helpers (spec 25). Every span write is best-effort: the
// tools path waits at most TRACE_RECORD_BUDGET_MS for the write and drops it
// past that; the webhook path starts its write in parallel with its lookups
// and never waits past the moment its own answer is ready. A dropped or
// failed write is logged as trace_dropped and never propagates: recording
// never changes or fails a result, and never counts as degraded.

import type { SessionClient } from "./deps.ts";
import type { TraceSpan } from "./actors/callSession.ts";
import { withTimeout } from "./util.ts";
import { logLine, errorMessage } from "./log.ts";

export const TRACE_RECORD_BUDGET_MS = 250;

function dropped(
  traceId: string,
  requestId: string,
  span: TraceSpan,
  reason: string,
  durationMs: number,
): void {
  logLine("error", "trace_dropped", {
    request_id: requestId,
    trace_id: traceId,
    hop: span.hop,
    name: span.name,
    outcome: "dropped",
    reason,
    duration_ms: durationMs,
  });
}

// The tools path awaits the span write under this cap. A write that would
// take longer is dropped (it may still land later — the actor call is not
// cancelled) and logged as trace_dropped.
export async function recordSpanCapped(
  session: SessionClient,
  span: TraceSpan,
  traceId: string,
  requestId: string,
  now: () => number,
  budgetMs: number = TRACE_RECORD_BUDGET_MS,
): Promise<void> {
  const start = now();
  const raced = await withTimeout(Promise.resolve(session.recordSpan(span)), budgetMs);
  if (!raced.ok) {
    dropped(traceId, requestId, span, raced.timedOut ? "timeout" : (raced.error ?? "error"), now() - start);
  }
}

// The webhook path opens its span write before its lookups begin: the write
// promise exists from that moment, and `settle` fires the one recordSpan RPC
// with the complete span as soon as the answer is built. The webhook never
// waits for the write past that moment (it does not wait for it at all), and
// a failed write never counts as degraded.
export interface OpenSpanWrite {
  settle(span: TraceSpan): void;
}

export function openSpanWrite(
  session: SessionClient,
  traceId: string,
  requestId: string,
  now: () => number,
): OpenSpanWrite {
  let settleSpan: ((span: TraceSpan) => void) | null = null;
  const ready = new Promise<TraceSpan>((resolve) => {
    settleSpan = resolve;
  });
  const startedAt = now();
  const write = ready.then((span) => session.recordSpan(span));
  void write.then(
    () => {},
    (err: unknown) => {
      // settle() always passes a complete span; the RPC itself failed.
      ready.then((span) => {
        dropped(traceId, requestId, span, errorMessage(err), now() - startedAt);
      });
    },
  );
  return {
    settle(span: TraceSpan): void {
      settleSpan?.(span);
    },
  };
}
