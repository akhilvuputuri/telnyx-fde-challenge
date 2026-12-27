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
  hop: string | null,
  name: string | null,
  reason: string,
  durationMs: number,
): void {
  logLine("error", "trace_dropped", {
    request_id: requestId,
    trace_id: traceId,
    hop,
    name,
    outcome: "dropped",
    reason,
    duration_ms: durationMs,
  });
}

// The tools path awaits the span write under this cap. A write that would
// take longer is dropped (it may still land later — the actor call is not
// cancelled) and logged as trace_dropped. Nothing from recording may
// escape: the session lookup, the call and the write are all inside the
// try, so a synchronous throw is logged like any other failure.
export async function recordSpanCapped(
  getSession: () => SessionClient,
  span: TraceSpan,
  traceId: string,
  requestId: string,
  now: () => number,
  budgetMs: number = TRACE_RECORD_BUDGET_MS,
): Promise<void> {
  const start = now();
  try {
    const raced = await withTimeout(Promise.resolve(getSession().recordSpan(span)), budgetMs);
    if (!raced.ok) {
      dropped(traceId, requestId, span.hop, span.name, raced.timedOut ? "timeout" : (raced.error ?? "error"), now() - start);
    }
  } catch (err) {
    dropped(traceId, requestId, span.hop, span.name, errorMessage(err), now() - start);
  }
}

// The webhook path opens its span write before its lookups begin. `warm()`
// sends a real, read-only RPC (`trace()`) at that moment — in parallel with
// the lookups — so the shared actor is warm before the first tools/call of
// a live call; `settle(span)` sends the one recordSpan RPC once the answer
// is built. Neither is waited for past the answer, neither can degrade it,
// and every rejection is handled: a failure is logged (trace_warm_failed or
// trace_dropped) and never propagates.
export interface OpenSpanWrite {
  warm(): void;
  settle(span: TraceSpan): void;
}

export function openSpanWrite(
  getSession: () => SessionClient,
  traceId: string,
  requestId: string,
  now: () => number,
): OpenSpanWrite {
  let session: SessionClient | null = null;
  try {
    session = getSession();
  } catch (err) {
    dropped(traceId, requestId, "webhook", null, errorMessage(err), 0);
  }
  return {
    warm(): void {
      if (session === null) return;
      const startedAt = now();
      try {
        void session.trace().then(
          undefined,
          (err: unknown) => {
            logLine("error", "trace_warm_failed", {
              request_id: requestId,
              trace_id: traceId,
              outcome: "error",
              reason: errorMessage(err),
              duration_ms: now() - startedAt,
            });
          },
        );
      } catch (err) {
        logLine("error", "trace_warm_failed", {
          request_id: requestId,
          trace_id: traceId,
          outcome: "error",
          reason: errorMessage(err),
          duration_ms: now() - startedAt,
        });
      }
    },
    settle(span: TraceSpan): void {
      if (session === null) return;
      const startedAt = now();
      try {
        void session.recordSpan(span).then(
          undefined,
          (err: unknown) => {
            dropped(traceId, requestId, span.hop, span.name, errorMessage(err), now() - startedAt);
          },
        );
      } catch (err) {
        dropped(traceId, requestId, span.hop, span.name, errorMessage(err), now() - startedAt);
      }
    },
  };
}
