// CallSession actor: per-conversation state — which parcel this call has
// verified, and the (single) escalation ticket, if any. The conversation id
// (from the MCP request's params._meta.telnyx_conversation_id) is the actor
// name, so verification can never be forged by the model.

import { StatefulActor } from "@telnyx/edge-runtime";
import { randomBytes } from "node:crypto";

export const SESSION_STATE_KEY = "state";

export interface SessionState {
  conversation_id: string;
  verified_parcel: string | null;
  verified_at: number | null;
  ticket_id: string | null;
  created_at: number;
}

export function emptySession(conversationId: string, now: number): SessionState {
  return {
    conversation_id: conversationId,
    verified_parcel: null,
    verified_at: null,
    ticket_id: null,
    created_at: now,
  };
}

export function applyRecordVerified(
  state: SessionState,
  tracking: string,
  now: number,
): SessionState {
  return { ...state, verified_parcel: tracking, verified_at: now };
}

export function newTicketId(): string {
  return `T-${randomBytes(4).toString("hex")}`;
}

// ---- call trace (spec 25, kinds per spec 28) ----
// One span per hop that touches the conversation: "webhook" (the
// dynamic-variables webhook), "mcp" (one tools/call) and "storage" (a
// storage hop, written by the case-file alarm of spec 26). Privacy is
// structural: a span is rebuilt from a fixed whitelist of fields before it
// is stored, so names, postcodes, phone numbers, tool arguments, `say`
// text and tracking numbers have no field to land in — only fixed dep
// names, outcome codes and timings are ever passed in. `outcome` is always
// the kind ok | refused | error | degraded (never a business code — that
// lives in `reason`), so a refusal is never rendered as a failure.

export const TRACE_KEY = "trace";
export const TRACE_MAX_SPANS = 200;
const TRACE_TEXT_MAX = 64;
const TRACE_ID_MAX = 64;
export const TRACE_DEP_MAX = 40;

export type TraceHop = "webhook" | "mcp" | "storage";
const TRACE_HOPS: readonly TraceHop[] = ["webhook", "mcp", "storage"];

export type TraceOutcome = "ok" | "refused" | "error" | "degraded";
const TRACE_OUTCOMES: readonly TraceOutcome[] = ["ok", "refused", "error", "degraded"];

export interface SpanDep {
  dep: string;
  ms: number;
  outcome: string;
}

export interface TraceSpan {
  at: number; // epoch ms when the hop started
  hop: TraceHop;
  name: string;
  request_id: string;
  outcome: TraceOutcome;
  reason: string | null; // the code (e.g. not_verified); null when ok
  duration_ms: number;
  deps: SpanDep[];
  /** Set by the actor when it had to truncate deps beyond TRACE_DEP_MAX. */
  deps_dropped?: number;
}

export function emptySpans(): TraceSpan[] {
  return [];
}

function clampInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : fallback;
}

function clampText(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function toDep(raw: unknown): SpanDep | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const dep = clampText(rec["dep"], TRACE_TEXT_MAX);
  if (dep === "") return null;
  return {
    dep,
    ms: clampInt(rec["ms"], 0),
    outcome: clampText(rec["outcome"], TRACE_TEXT_MAX),
  };
}

// Rebuild a span from the whitelist. Anything a caller adds beyond the
// listed fields is dropped here. An unknown hop or an unknown outcome kind
// is a caller bug: it throws before anything is written, and the recording
// wrapper around every call catches it (recording never changes or fails a
// response).
export function toSpan(raw: unknown): TraceSpan {
  const rec =
    raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const hop = typeof rec["hop"] === "string" ? (rec["hop"] as TraceHop) : ("" as TraceHop);
  if (!TRACE_HOPS.includes(hop)) {
    throw new Error(`trace: unknown hop ${JSON.stringify(String(rec["hop"]))}`);
  }
  const outcome =
    typeof rec["outcome"] === "string" ? (rec["outcome"] as TraceOutcome) : ("" as TraceOutcome);
  if (!TRACE_OUTCOMES.includes(outcome)) {
    throw new Error(`trace: unknown outcome ${JSON.stringify(String(rec["outcome"]))}`);
  }
  const deps: SpanDep[] = [];
  const depsRaw = Array.isArray(rec["deps"]) ? rec["deps"] : [];
  for (const depRaw of depsRaw.slice(0, TRACE_DEP_MAX)) {
    const dep = toDep(depRaw);
    if (dep !== null) deps.push(dep);
  }
  const reason = rec["reason"];
  return {
    at: clampInt(rec["at"], 0),
    hop,
    name: clampText(rec["name"], TRACE_TEXT_MAX),
    request_id: clampText(rec["request_id"], TRACE_ID_MAX),
    outcome,
    reason: typeof reason === "string" ? reason.slice(0, TRACE_TEXT_MAX) : null,
    duration_ms: clampInt(rec["duration_ms"], 0),
    deps,
    deps_dropped: Math.max(0, depsRaw.length - TRACE_DEP_MAX),
  };
}

export function applyRecordSpan(spans: TraceSpan[], span: TraceSpan): TraceSpan[] {
  const next = spans.length >= TRACE_MAX_SPANS
    ? [...spans.slice(spans.length - TRACE_MAX_SPANS + 1), span]
    : [...spans, span];
  return next;
}

export class CallSession extends StatefulActor {
  private async load(now: number): Promise<SessionState> {
    const existing = await this.ctx.storage.get<SessionState>(SESSION_STATE_KEY);
    if (existing !== undefined && existing !== null) return existing;
    return emptySession(this.ctx.id, now);
  }

  async recordVerifiedParcel(
    tracking: string,
    now: number,
  ): Promise<{ recorded: true }> {
    const state = await this.load(now);
    await this.ctx.storage.put(
      SESSION_STATE_KEY,
      applyRecordVerified(state, tracking, now),
    );
    return { recorded: true };
  }

  async isVerifiedForParcel(tracking: string): Promise<boolean> {
    const state = await this.load(Date.now());
    return state.verified_parcel === tracking;
  }

  // One ticket per conversation: repeating the call returns the same id.
  async ensureTicket(now: number): Promise<{ ticket_id: string; created: boolean }> {
    const state = await this.load(now);
    if (state.ticket_id !== null) {
      return { ticket_id: state.ticket_id, created: false };
    }
    const ticketId = newTicketId();
    await this.ctx.storage.put(SESSION_STATE_KEY, {
      ...state,
      ticket_id: ticketId,
    });
    return { ticket_id: ticketId, created: true };
  }

  // Spans live under their own storage key so a conversation's trace can
  // fill up without touching its verified-parcel/ticket state.
  async recordSpan(span: TraceSpan): Promise<{ recorded: true }> {
    const stored = toSpan(span);
    const spans = (await this.ctx.storage.get<TraceSpan[]>(TRACE_KEY)) ?? emptySpans();
    await this.ctx.storage.put(TRACE_KEY, applyRecordSpan(spans, stored));
    return { recorded: true };
  }

  // Read-only: returns null when nothing was recorded for this conversation,
  // and never writes (the trace reference function must not create state).
  async trace(): Promise<TraceSpan[] | null> {
    const spans = await this.ctx.storage.get<TraceSpan[]>(TRACE_KEY);
    if (spans === undefined || spans === null || spans.length === 0) return null;
    return spans;
  }
}
