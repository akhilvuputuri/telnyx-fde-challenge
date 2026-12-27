// Case files (spec 26): one JSON object per escalation ticket in object
// storage, written once by the CallSession alarm and read by
// GET /cases/<ticket_id>. Written once, read by people, kept after the call
// state is gone — never queried or updated, which is why it is an object in
// a bucket and not KV or actor state.
//
// The pure helpers below (key format, retry schedule, file shape) are shared
// by the actor that writes and the route that reads, so both agree on the
// object key and the schedule.

// The parcel-trace reference function (trace/), by func id
// 0889694a-fd4e-4f2f-a327-195943673538 — the same base the README publishes.
// A colleague opens <base>/trace/<conversation id> to see the call's path.
export const TRACE_REFERENCE_BASE_URL =
  "https://parcel-trace-0889694a-f.telnyxcompute.com";

export function traceUrlFor(conversationId: string): string {
  return `${TRACE_REFERENCE_BASE_URL}/trace/${conversationId}`;
}

// reason and summary are caller text, stored in the outbox entry (actor
// state) and in the object. A cap keeps one runaway call from bloating the
// session state or the object; the tool's reply is unchanged.
export const CASE_FILE_TEXT_MAX = 2_000;

// One ticket id looks like T-<8 lowercase hex> (see newTicketId in the
// CallSession actor). The route answers 400 for anything else and never
// touches the bucket for a malformed id.
export const TICKET_ID_PATTERN = /^T-[0-9a-f]{8}$/;

export function isTicketId(candidate: string): boolean {
  return TICKET_ID_PATTERN.test(candidate);
}

/** cases/<ticket_id>.json — the object key the alarm writes and the route reads. */
export function caseFileKey(ticketId: string): string {
  return `cases/${ticketId}.json`;
}

// Retry backoff after a failed alarm attempt: 5 s, 30 s, 2 min, then every
// 10 min, at most 24 h (from the ticket's creation) before giving up.
export const CASE_FILE_RETRIES_MS: readonly number[] = [5_000, 30_000, 120_000];
export const CASE_FILE_RETRY_MS = 600_000;
export const CASE_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

/** Delay before the retry that follows attempt `attemptsSoFar` (0-based). */
export function caseFileRetryDelayMs(attemptsSoFar: number): number {
  if (attemptsSoFar < CASE_FILE_RETRIES_MS.length) {
    return CASE_FILE_RETRIES_MS[attemptsSoFar]!;
  }
  return CASE_FILE_RETRY_MS;
}

export type CaseFileSchedule =
  | { retryAt: number }
  | { giveUp: true };

/**
 * What the alarm does after a failed attempt: schedule the next retry, or
 * give up. The next retry must land within 24 h of the ticket's creation —
 * a retry that would land past that is not scheduled, and the entry is
 * given up instead.
 */
export function caseFileNextSchedule(
  createdAt: number,
  attemptsSoFar: number,
  now: number,
): CaseFileSchedule {
  const retryAt = now + caseFileRetryDelayMs(attemptsSoFar);
  if (retryAt - createdAt >= CASE_FILE_MAX_AGE_MS) {
    return { giveUp: true };
  }
  return { retryAt };
}

// The pending outbox entry stored inside the session state (same write as
// the ticket id). Carries everything the case file needs; the alarm turns it
// into the stored object.
export interface PendingCaseFile {
  ticket_id: string;
  created_at: number; // epoch ms; the 24 h give-up window anchors here
  conversation_id: string;
  reason: string;
  summary: string;
  tracking_number: string | null; // verified parcel in this conversation, if any
  trace_url: string;
  attempts: number; // completed hand-off attempts by the CallSession; the CaseWriter counts its put attempts separately
}

export interface CaseFile {
  ticket_id: string;
  created_at: string; // ISO 8601, UTC — the file is read by people
  conversation_id: string;
  reason: string;
  summary: string;
  tracking_number: string | null;
  trace_url: string;
}

export function buildCaseFile(entry: PendingCaseFile): CaseFile {
  return {
    ticket_id: entry.ticket_id,
    created_at: new Date(entry.created_at).toISOString(),
    conversation_id: entry.conversation_id,
    reason: entry.reason,
    summary: entry.summary,
    tracking_number: entry.tracking_number,
    trace_url: entry.trace_url,
  };
}
