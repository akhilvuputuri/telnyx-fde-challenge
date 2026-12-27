// CaseWriter actor (spec 31): one instance per ticket id — the slow
// object-storage put for a case file lives here, not in the conversation's
// CallSession. Measured live (27 Dec 2026): a CASE_FILES.put inside the
// CallSession alarm took 1.9-3.4 s, and since an actor runs one method at a
// time, the conversation's own next tool call queued behind it. The CallSession
// keeps its outbox and hands each pending entry here; this actor's alarm does
// the put with the same retry-and-give-up schedule (the code moved here from
// CallSession, not copied), so a slow bucket can only delay this instance.

import { StatefulActor } from "@telnyx/edge-runtime";
import type { AlarmInfo } from "@telnyx/edge-runtime";
import {
  buildCaseFile,
  caseFileKey,
  caseFileNextSchedule,
  type PendingCaseFile,
} from "../casefiles.ts";
import { logLine, errorMessage } from "../log.ts";
import type { TraceSpan } from "./callSession.ts";

export const CASE_WRITER_STATE_KEY = "state";

// After the object is written this actor keeps only this marker — never the
// caller's text (reason, summary, tracking number) — so a redelivered enqueue
// cannot schedule a second write.
export interface StoredCaseFileMarker {
  ticket_id: string;
  stored_at: number;
}

export interface CaseWriterState {
  pending: PendingCaseFile | null;
  attempts: number; // completed put attempts by this actor
  stored: StoredCaseFileMarker | null;
}

export function emptyWriterState(): CaseWriterState {
  return { pending: null, attempts: 0, stored: null };
}

export class CaseWriter extends StatefulActor {
  private async load(): Promise<CaseWriterState> {
    const existing = await this.ctx.storage.get<CaseWriterState>(CASE_WRITER_STATE_KEY);
    if (existing === undefined || existing === null) return emptyWriterState();
    return existing;
  }

  // Hand-off from the conversation's CallSession outbox: store the entry and
  // arm this actor's alarm for now, return at once. Idempotent for the same
  // ticket — a redelivered enqueue must not queue a second put, restart the
  // retry schedule, or rewrite a stored file. The instance is named by the
  // ticket id, so "same ticket" is the only enqueue this actor ever sees.
  //
  // An enqueue is acknowledged only once the entry is stored AND this
  // actor's alarm is armed: if `setAlarm` fails, the error reaches the
  // caller, whose outbox keeps its entry and retries — otherwise the entry
  // would sit here with nothing to deliver it.
  async enqueue(entry: PendingCaseFile): Promise<{ enqueued: true }> {
    const state = await this.load();
    if (state.stored !== null && state.stored.ticket_id === entry.ticket_id) {
      return { enqueued: true };
    }
    if (state.pending !== null && state.pending.ticket_id === entry.ticket_id) {
      // Already queued with its own schedule. If its alarm went missing (a
      // failed setAlarm left it stranded), a redelivered enqueue re-arms it.
      const armed = await this.ctx.storage.getAlarm();
      if (armed === null) await this.ctx.storage.setAlarm(Date.now());
      return { enqueued: true };
    }
    await this.ctx.storage.put(CASE_WRITER_STATE_KEY, {
      pending: entry,
      attempts: 0,
      stored: state.stored,
    });
    await this.ctx.storage.setAlarm(Date.now());
    return { enqueued: true };
  }

  // The put, with retries and give-up — the code moved here from
  // CallSession.alarm (spec 26/30), unchanged in behaviour: write the object,
  // clear the pending entry on success, retry with backoff (5 s, 30 s, 2 min,
  // then every 10 min, at most 24 h from creation) on failure, and log it as
  // given up past that. One storage span per attempt — ok or error, with the
  // CASE_FILES.put timing, and none of the file's content (spec 25 rules).
  //
  // After the storage wait the state is read again, and only the pending
  // entry is changed, and only if it still belongs to this ticket: the
  // re-read is the defence in depth and the re-check the alarms page asks
  // for ("Plan for the handler to run more than once ... re-check state in
  // `storage` before applying effects"). This instance is named by the
  // ticket id, so a different ticket id in its state would be a caller bug;
  // the check is kept for that shape, exactly as in CallSession before it.
  async alarm(alarmInfo: AlarmInfo): Promise<void> {
    const started = Date.now();
    const state = await this.load();
    const pending = state.pending;
    if (pending === null) {
      // Nothing to deliver (the platform can fire an alarm left from an
      // earlier revision): make sure no alarm stays armed.
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const putOutcome = await this.putCaseFile(pending);
    const durationMs = Date.now() - started;
    const fresh = await this.load();
    const sameTicket =
      fresh.pending !== null && fresh.pending.ticket_id === pending.ticket_id;
    if (putOutcome.outcome === "ok") {
      if (sameTicket) {
        await this.ctx.storage.put(CASE_WRITER_STATE_KEY, {
          pending: null,
          attempts: fresh.attempts,
          stored: { ticket_id: pending.ticket_id, stored_at: started },
        });
        await this.ctx.storage.deleteAlarm();
      }
      logLine("info", "case_file", {
        request_id: null,
        trace_id: pending.conversation_id,
        ticket_id: pending.ticket_id,
        outcome: "ok",
        retry: alarmInfo.isRetry,
        duration_ms: durationMs,
      });
      return;
    }
    const schedule = caseFileNextSchedule(pending.created_at, state.attempts, started);
    if ("giveUp" in schedule) {
      if (sameTicket) {
        await this.ctx.storage.put(CASE_WRITER_STATE_KEY, {
          pending: null,
          attempts: fresh.attempts,
          stored: fresh.stored,
        });
        await this.ctx.storage.deleteAlarm();
      }
      logLine("error", "case_file_gave_up", {
        request_id: null,
        trace_id: pending.conversation_id,
        ticket_id: pending.ticket_id,
        outcome: "error",
        attempts: state.attempts + 1,
        age_ms: started - pending.created_at,
        error: putOutcome.error,
        duration_ms: durationMs,
      });
      return;
    }
    if (sameTicket) {
      await this.ctx.storage.put(CASE_WRITER_STATE_KEY, {
        pending: fresh.pending,
        attempts: state.attempts + 1,
        stored: fresh.stored,
      });
      await this.ctx.storage.setAlarm(schedule.retryAt);
    }
    logLine("error", "case_file_retry", {
      request_id: null,
      trace_id: pending.conversation_id,
      ticket_id: pending.ticket_id,
      outcome: "error",
      attempts: state.attempts + 1,
      next_retry_ms: schedule.retryAt - started,
      error: putOutcome.error,
      duration_ms: durationMs,
    });
  }

  // One attempt to write the object, then the storage span for it — success
  // or failure — recorded on the owning conversation's CallSession through
  // the CALL_SESSION binding (spec 31). Recording never changes or fails the
  // attempt's outcome: a lost or failed span must not cause a second write
  // of the object, so the result is decided by the put alone.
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
    // The span write is started, not awaited: awaiting it would let this
    // alarm queue behind the conversation's CallSession, which on a
    // redelivered hand-off is itself waiting for this writer's enqueue — a
    // cycle. Losing a span is allowed (spec 31, item 3), so the rejection
    // is handled here and the alarm goes on.
    // The alarm has no HTTP request behind it; an empty request_id marks
    // that in the span (the span whitelist keeps request_id a string).
    // The span carries a fixed code: the trace page is public, so the raw
    // storage error (which can name the bucket) stays in the log line.
    this.env.CALL_SESSION.idFromName(pending.conversation_id)
      .recordSpan({
        at: putStart,
        hop: "storage",
        name: "case_file",
        request_id: "",
        outcome,
        reason: outcome === "ok" ? null : "storage_error",
        duration_ms: putMs,
        deps: [{ dep: "CASE_FILES.put", ms: putMs, outcome }],
      } satisfies TraceSpan)
      .catch(() => {
        // a lost span never breaks the retry schedule or causes a second write
      });
    return { outcome, error };
  }
}
