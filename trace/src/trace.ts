// Types and path parsing for the trace reference function. This function
// ships NO actor class: the CallSession type is owned by parcel-hotline
// (backend/), and the binding below routes to the same durable actor. The
// stub type exposes only trace(), so this function has no way to write —
// no recordSpan, no session state, nothing but reads.

import type {
  ActorNamespace,
  ActorStub,
  IdFromNameOptions,
} from "@telnyx/edge-runtime";

export interface SpanDep {
  dep: string;
  ms: number;
  outcome: string;
}

export type TraceHop = "webhook" | "mcp" | "storage";

export interface TraceSpan {
  at: number; // epoch ms when the hop started
  hop: TraceHop;
  name: string;
  request_id: string;
  outcome: string;
  reason: string | null;
  duration_ms: number;
  deps: SpanDep[];
  /** Set by the recording actor when it truncated deps beyond its cap. */
  deps_dropped?: number;
}

export interface Trace {
  trace_id: string;
  spans: TraceSpan[];
}

// The owner's actor, narrowed to its read surface: trace() and nothing else.
export interface CallTraceStub extends ActorStub {
  trace(): Promise<TraceSpan[] | null>;
}

export interface CallTraceNamespace extends ActorNamespace {
  idFromName(name: string, options?: IdFromNameOptions): CallTraceStub;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TracePath {
  /** The UUID of the path segment, or null when it is not a UUID (400). */
  id: string | null;
  json: boolean;
}

/** /trace/<uuid>.json and /trace/<uuid>; null when the path is not a trace path. */
export function parseTracePath(path: string): TracePath | null {
  const match = /^\/trace\/([^/]*?)(\.json)?$/.exec(path);
  if (match === null) return null;
  const raw = match[1]!;
  return { id: UUID.test(raw) ? raw.toLowerCase() : null, json: match[2] === ".json" };
}

/** Order spans for the timeline: by start time, oldest first. */
export function inOrder(spans: TraceSpan[]): TraceSpan[] {
  return [...spans].sort((a, b) => a.at - b.at);
}

/** Start offsets in ms relative to the first (earliest) span. */
export function startOffsets(spans: TraceSpan[]): number[] {
  const first = spans.length > 0 ? Math.min(...spans.map((s) => s.at)) : 0;
  return spans.map((s) => s.at - first);
}

/** A business refusal (outcome "refused") is not a failure; anything that
 * is neither ok nor refused — "error", "degraded", or an unknown kind — is. */
export function isFailure(span: TraceSpan): boolean {
  return span.outcome !== "ok" && span.outcome !== "refused";
}
