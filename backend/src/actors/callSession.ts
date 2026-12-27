// CallSession actor: per-conversation state — which parcel this call has
// verified, and the (single) escalation ticket, if any. The conversation id
// (from the MCP request's params._meta.telnyx_conversation_id) is the actor
// name, so verification can never be forged by the model.

import { StatefulActor } from "@telnyx/edge-runtime";
import type { AlarmInfo } from "@telnyx/edge-runtime";
import { randomBytes } from "node:crypto";
import {
  buildCaseFile,
  caseFileKey,
  caseFileNextSchedule,
  CASE_FILE_TEXT_MAX,
  type PendingCaseFile,
} from "../casefiles.ts";
import { logLine, errorMessage } from "../log.ts";

export const SESSION_STATE_KEY = "state";

export interface SessionState {
  conversation_id: string;
  verified_parcel: string | null;
  verified_at: number | null;
  ticket_id: string | null;
  pending_case_file: PendingCaseFile | null;
  created_at: number;
}

export function emptySession(conversationId: string, now: number): SessionState {
  return {
    conversation_id: conversationId,
    verified_parcel: null,
    verified_at: null,
    ticket_id: null,
    pending_case_file: null,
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
    if (existing === undefined || existing === null) return emptySession(this.ctx.id, now);
    // Older stored states have no pending_case_file; normalise it to null.
    return { ...existing, pending_case_file: existing.pending_case_file ?? null };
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
  // Creating the ticket also stores the pending case file in the SAME write
  // (the outbox entry for spec 26) and sets an alarm for now; the alarm
  // later writes the object to the bucket. The caller never waits for
  // object storage here, and a storage outage never fails a ticket: if the
  // alarm cannot be scheduled the file is logged as failed, and the ticket
  // itself is already durable.
  async ensureTicket(
    now: number,
    caseFile: { reason: string; summary: string; trace_url: string },
  ): Promise<{ ticket_id: string; created: boolean }> {
    const state = await this.load(now);
    if (state.ticket_id !== null) {
      // No second ticket, and the stored file (if any) is never rewritten.
      // A failed setAlarm would otherwise strand the entry: the ticket is
      // stored, nothing retries, and this call returns early — so when the
      // case file is still pending and no alarm is armed, arm it again.
      if (state.pending_case_file !== null) {
        try {
          const armed = await this.ctx.storage.getAlarm();
          if (armed === null) await this.armCaseFileAlarm(state.ticket_id, now);
        } catch {
          // getAlarm itself failing: the next call can try again
        }
      }
      return { ticket_id: state.ticket_id, created: false };
    }
    const ticketId = newTicketId();
    const pending: PendingCaseFile = {
      ticket_id: ticketId,
      created_at: now,
      conversation_id: this.ctx.id,
      reason: caseFile.reason.slice(0, CASE_FILE_TEXT_MAX),
      summary: caseFile.summary.slice(0, CASE_FILE_TEXT_MAX),
      tracking_number: state.verified_parcel,
      trace_url: caseFile.trace_url,
      attempts: 0,
    };
    await this.ctx.storage.put(SESSION_STATE_KEY, {
      ...state,
      ticket_id: ticketId,
      pending_case_file: pending,
    });
    await this.armCaseFileAlarm(ticketId, now);
    return { ticket_id: ticketId, created: true };
  }

  // Schedule the outbox alarm for now; a failure is logged and never fails
  // the ticket (a later call re-arms a stranded entry).
  private async armCaseFileAlarm(ticketId: string, now: number): Promise<void> {
    try {
      await this.ctx.storage.setAlarm(now);
    } catch (err) {
      logLine("error", "case_file_alarm_failed", {
        request_id: null,
        trace_id: this.ctx.id,
        ticket_id: ticketId,
        outcome: "error",
        duration_ms: 0,
        error: errorMessage(err),
      });
    }
  }

  // The outbox: write the pending case file to the bucket, clear the entry
  // on success, retry with backoff (5 s, 30 s, 2 min, then every 10 min, at
  // most 24 h from creation) on failure, and log it as given up past that.
  // One storage span is recorded per attempt — success and failure alike —
  // without any of the file's content (spec 25 rules).
  //
  // After the storage wait the state is read again, and only the pending
  // entry is changed, and only if it still belongs to this ticket: a write
  // from another method of this actor that landed during the wait (a
  // verification, a ticket) must survive. Does the platform document that
  // methods of one actor can interleave during a wait? No — the opposite:
  // the execution model page (developers.telnyx.com/docs/edge-compute/
  // stateful-actors/concepts/execution-model.md, guarantee 2) documents
  // "One call at a time — no concurrency inside an instance. One thread per
  // instance runs each method to completion before the next starts. `await`
  // yields the thread, but the next call still won't start until your
  // method returns.", and the alarms page
  // (developers.telnyx.com/docs/edge-compute/stateful-actors/alarms.md)
  // adds that the handler "inherits the same single-threaded dispatch
  // guarantee as any other method. You don't need a lock around the state
  // the alarm touches." So per the docs this interleaving cannot happen;
  // the re-read below is defence in depth against a dispatch that does not
  // keep that promise (and the re-check the alarms page itself demands:
  // "Plan for the handler to run more than once ... re-check state in
  // `storage` before applying effects"), not an observed behaviour.
  async alarm(alarmInfo: AlarmInfo): Promise<void> {
    const started = Date.now();
    const state = await this.load(started);
    const pending = state.pending_case_file;
    if (pending === null) {
      // Nothing to deliver (the platform can fire an alarm left from an
      // earlier revision): make sure no alarm stays armed.
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const putOutcome = await this.putCaseFile(pending);
    const durationMs = Date.now() - started;
    const fresh = await this.load(started);
    const freshPending = fresh.pending_case_file;
    const sameTicket =
      freshPending !== null && freshPending.ticket_id === pending.ticket_id;
    if (putOutcome.outcome === "ok") {
      if (sameTicket) {
        await this.ctx.storage.put(SESSION_STATE_KEY, {
          ...fresh,
          pending_case_file: null,
        });
        await this.ctx.storage.deleteAlarm();
      }
      logLine("info", "case_file", {
        request_id: null,
        trace_id: this.ctx.id,
        ticket_id: pending.ticket_id,
        outcome: "ok",
        retry: alarmInfo.isRetry,
        duration_ms: durationMs,
      });
      return;
    }
    const schedule = caseFileNextSchedule(pending.created_at, pending.attempts, started);
    if ("giveUp" in schedule) {
      if (sameTicket) {
        await this.ctx.storage.put(SESSION_STATE_KEY, {
          ...fresh,
          pending_case_file: null,
        });
        await this.ctx.storage.deleteAlarm();
      }
      logLine("error", "case_file_gave_up", {
        request_id: null,
        trace_id: this.ctx.id,
        ticket_id: pending.ticket_id,
        outcome: "error",
        attempts: pending.attempts + 1,
        age_ms: started - pending.created_at,
        error: putOutcome.error,
        duration_ms: durationMs,
      });
      return;
    }
    if (sameTicket) {
      await this.ctx.storage.put(SESSION_STATE_KEY, {
        ...fresh,
        pending_case_file: { ...pending, attempts: pending.attempts + 1 },
      });
      await this.ctx.storage.setAlarm(schedule.retryAt);
    }
    logLine("error", "case_file_retry", {
      request_id: null,
      trace_id: this.ctx.id,
      ticket_id: pending.ticket_id,
      outcome: "error",
      attempts: pending.attempts + 1,
      next_retry_ms: schedule.retryAt - started,
      error: putOutcome.error,
      duration_ms: durationMs,
    });
  }

  // One attempt to write the object, then the storage span for it — success
  // or failure — recorded on this conversation's CallSession. Recording
  // never changes or fails the attempt's outcome, so a span-write failure
  // cannot cause a second write of the object.
  private async putCaseFile(
    pending: PendingCaseFile,
  ): Promise<{ outcome: "ok" | "error"; error: string | null }> {
    const putStart = Date.now();
    const key = caseFileKey(pending.ticket_id);
    const body = JSON.stringify(buildCaseFile(pending));
    let outcome: "ok" | "error";
    let error: string | null = null;
    try {
      await this.env.CASE_FILES.put(key, body, {
        httpMetadata: { contentType: "application/json" },
      });
      outcome = "ok";
    } catch (err) {
      outcome = "error";
      error = errorMessage(err);
    }
    const putMs = Date.now() - putStart;
    try {
      // The alarm has no HTTP request behind it; an empty request_id marks
      // that in the span (the span whitelist keeps request_id a string).
      // The span carries a fixed code: the trace page is public, so the raw
      // storage error (which can name the bucket) stays in the log line.
      await this.recordSpan({
        at: putStart,
        hop: "storage",
        name: "case_file",
        request_id: "",
        outcome,
        reason: outcome === "ok" ? null : "storage_error",
        duration_ms: putMs,
        deps: [{ dep: "CASE_FILES.put", ms: putMs, outcome }],
      });
    } catch {
      // even the span write failing must not break the retry schedule
    }
    return { outcome, error };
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
