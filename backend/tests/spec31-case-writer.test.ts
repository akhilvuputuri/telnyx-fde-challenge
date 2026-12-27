// Spec 31: slow storage must not hold up the call. The object-storage put
// for a case file moved out of the conversation's CallSession into a new
// CaseWriter actor (one instance per ticket id, binding CASE_WRITER). The
// CallSession keeps the outbox (ticket + pending entry in one write, alarm
// for now) and its alarm only hands the entry to `CaseWriter.enqueue`, which
// stores it, arms the writer's own alarm and returns at once — the put, its
// retries and its give-up run in the writer, reporting the storage span back
// through `CallSession.recordSpan`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { callTool } from "../src/tools.ts";
import {
  traceUrlFor,
  CASE_FILE_MAX_AGE_MS,
  type PendingCaseFile,
} from "../src/casefiles.ts";
import { captureLogs, makeFakeDeps, testUuid, toolCtx } from "./fakes.ts";

type Deps = ReturnType<typeof makeFakeDeps>;

const MIN = 60_000;

// The tool path with default (wall-clock) deps, as in spec 26.
async function createTicket(deps: Deps, conversationId: string): Promise<string> {
  const result = await callTool(toolCtx(deps, { conversationId }), "create_escalation_ticket", {
    reason: "parcel delayed twice",
    summary: "Second delay this week, caller is upset",
  });
  assert.equal(result.ok, true);
  return result.ticket_id as string;
}

// The pending entry the CallSession hands over, as ensureTicket builds it.
function entry(ticketId: string, conversationId: string, now: number): PendingCaseFile {
  return {
    ticket_id: ticketId,
    created_at: now,
    conversation_id: conversationId,
    reason: "parcel delayed twice",
    summary: "Second delay this week, caller is upset",
    tracking_number: "MP1002",
    trace_url: `https://parcel-trace-0889694a-f.telnyxcompute.com/trace/${conversationId}`,
    attempts: 0,
  };
}

// Enqueue through the writer's client (the same stub CallSession reaches by
// its binding) and return the writer alarm time, if armed.
async function enqueue(deps: Deps, pending: PendingCaseFile): Promise<void> {
  await deps.caseWriter(pending.ticket_id).enqueue(pending);
}

// ---- 1. enqueue: store the entry, arm the alarm, return at once ------------

test("enqueue stores the entry and arms the writer alarm for now, without touching the bucket", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-writer-enqueue");
  const ticketId = "T-1a2b3c4d";
  await enqueue(deps, entry(ticketId, conversationId, Date.now()));

  const state = deps.writerState(ticketId);
  assert.ok(state !== null);
  assert.equal(state!.pending!.ticket_id, ticketId);
  assert.equal(state!.pending!.conversation_id, conversationId);
  assert.equal(state!.attempts, 0);
  assert.equal(state!.stored, null);
  assert.ok(deps.writerAlarmAt(ticketId) !== null);
  assert.equal(deps.caseFilePuts().length, 0);
});

test("enqueue is idempotent for the same ticket: one entry, one schedule, no second alarm", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-writer-idem");
  const ticketId = "T-2b3c4d5e";
  const pending = entry(ticketId, conversationId, Date.now());
  await enqueue(deps, pending);

  // A failed put leaves one counted attempt and a retry alarm.
  deps.failCaseFilePuts(1);
  await deps.deliverWriterAlarm(ticketId);
  const afterFailure = deps.writerState(ticketId)!;
  assert.equal(afterFailure.attempts, 1);
  const retryAt = deps.writerAlarmAt(ticketId)!;
  assert.ok(retryAt > Date.now() + 4_500 && retryAt < Date.now() + 5_500);

  // A redelivered enqueue changes nothing: same entry, same schedule.
  await enqueue(deps, pending);
  const state = deps.writerState(ticketId)!;
  assert.equal(state.attempts, 1);
  assert.equal(state.pending!.ticket_id, ticketId);
  assert.equal(deps.writerAlarmAt(ticketId), retryAt);
  assert.equal(deps.caseFilePuts().length, 0);

  // The retry lands: one object, the entry cleared.
  await deps.deliverWriterAlarm(ticketId);
  assert.equal(deps.caseFilePuts().length, 1);
  assert.equal(deps.writerState(ticketId)!.pending, null);
});

test("enqueue after the file is stored is acknowledged without a rewrite or a new alarm", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-writer-stored");
  const ticketId = "T-3c4d5e6f";
  const pending = entry(ticketId, conversationId, Date.now());
  await enqueue(deps, pending);
  await deps.deliverWriterAlarm(ticketId);

  assert.equal(deps.caseFilePuts().length, 1);
  assert.equal(deps.writerAlarmAt(ticketId), null);

  // The redelivered enqueue (a session crash before it cleared its entry)
  // is acknowledged, and nothing is written again.
  await enqueue(deps, pending);
  const state = deps.writerState(ticketId)!;
  assert.equal(state.pending, null);
  assert.ok(state.stored !== null);
  assert.equal(state.stored!.ticket_id, ticketId);
  assert.equal(deps.caseFilePuts().length, 1);
  assert.equal(deps.writerAlarmAt(ticketId), null);
});

test("the stored marker keeps no caller text", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-writer-marker");
  const ticketId = "T-4d5e6f70";
  await enqueue(deps, entry(ticketId, conversationId, Date.now()));
  await deps.deliverWriterAlarm(ticketId);

  const text = JSON.stringify(deps.writerState(ticketId));
  assert.ok(text !== null);
  for (const leak of ["parcel delayed twice", "Second delay", "MP100"]) {
    assert.equal(text!.includes(leak), false, `writer state leaked ${leak}`);
  }
});

test("a redelivered enqueue re-arms a stranded alarm: the failed arm is not acknowledged", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-writer-strand");
  const ticketId = "T-5e6f7081";
  const pending = entry(ticketId, conversationId, Date.now());

  deps.failWriterSetAlarms(ticketId, 1);
  await assert.rejects(enqueue(deps, pending), /simulated alarm scheduling failure/);

  // The entry is stored, but no alarm is armed: the writer must not have
  // acknowledged the enqueue.
  assert.equal(deps.writerAlarmAt(ticketId), null);
  assert.ok(deps.writerState(ticketId)!.pending !== null);

  // The redelivered enqueue re-arms the alarm for now.
  await enqueue(deps, pending);
  assert.ok(deps.writerAlarmAt(ticketId) !== null);
});

// ---- 2. the writer's alarm: put, span, retry, give up ----------------------

test("the writer alarm writes the object, keeps only the marker, and clears the alarm", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-writer-alarm");
  const ticketId = "T-6f708192";
  const pending = entry(ticketId, conversationId, Date.now());
  await enqueue(deps, pending);
  await deps.deliverWriterAlarm(ticketId);

  const stored = deps.caseObject(`cases/${ticketId}.json`);
  assert.ok(stored !== null);
  const file = JSON.parse(stored!) as Record<string, unknown>;
  assert.equal(file.ticket_id, ticketId);
  assert.equal(file.conversation_id, conversationId);
  assert.equal(file.reason, "parcel delayed twice");
  assert.equal(file.tracking_number, "MP1002");

  const state = deps.writerState(ticketId)!;
  assert.equal(state.pending, null);
  assert.ok(state.stored !== null);
  assert.equal(state.stored!.ticket_id, ticketId);
  assert.equal(deps.writerAlarmAt(ticketId), null);
});

test("the writer records its storage span on the conversation's CallSession, without content", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-writer-span");
  const ticketId = "T-708192a3";
  await enqueue(deps, entry(ticketId, conversationId, Date.now()));

  deps.failCaseFilePuts(1);
  await deps.deliverWriterAlarm(ticketId);
  const failedSpan = (await deps.session(conversationId).trace())!.at(-1)!;
  assert.equal(failedSpan.hop, "storage");
  assert.equal(failedSpan.name, "case_file");
  assert.equal(failedSpan.outcome, "error");
  assert.equal(failedSpan.reason, "storage_error");
  assert.deepEqual(failedSpan.deps, [
    { dep: "CASE_FILES.put", ms: failedSpan.deps[0]!.ms, outcome: "error" },
  ]);

  await deps.deliverWriterAlarm(ticketId);
  const okSpan = (await deps.session(conversationId).trace())!.at(-1)!;
  assert.equal(okSpan.outcome, "ok");
  assert.equal(okSpan.reason, null);

  // No content in any span.
  const text = JSON.stringify(await deps.session(conversationId).trace());
  for (const leak of ["parcel delayed twice", "Second delay", "MP100"]) {
    assert.equal(text!.includes(leak), false, `span leaked ${leak}`);
  }
});

test("a failed put keeps the writer entry and retries with backoff, then succeeds", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-writer-retry");
  const ticketId = "T-8192a3b4";
  const pending = entry(ticketId, conversationId, Date.now());
  await enqueue(deps, pending);

  deps.failCaseFilePuts(1);
  await deps.deliverWriterAlarm(ticketId);
  const state = deps.writerState(ticketId)!;
  assert.equal(state.attempts, 1);
  assert.ok(state.pending !== null);
  const retryAt = deps.writerAlarmAt(ticketId)!;
  assert.ok(retryAt > Date.now() + 4_500 && retryAt < Date.now() + 5_500);

  await deps.deliverWriterAlarm(ticketId);
  assert.equal(deps.caseFilePuts().length, 1);
  assert.equal(deps.writerState(ticketId)!.pending, null);
  assert.equal(deps.writerAlarmAt(ticketId), null);
});

test("past 24 h of put failures the writer logs it as given up and stops", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-writer-giveup");
  const ticketId = "T-92a3b4c5";
  try {
    await enqueue(deps, entry(ticketId, conversationId, Date.now()));

    // Age the writer's pending entry past the 24 h window.
    const state = deps.writerState(ticketId)!;
    await deps.putWriterState(ticketId, {
      ...state,
      pending: { ...state.pending!, created_at: Date.now() - 24 * 60 * MIN - MIN },
    });

    deps.failCaseFilePuts(1);
    await deps.deliverWriterAlarm(ticketId);

    assert.equal(deps.caseFilePuts().length, 0); // never written
    assert.equal(deps.writerState(ticketId)!.pending, null);
    assert.equal(deps.writerAlarmAt(ticketId), null);

    const givenUp = capture.lines.filter((l) => l.event === "case_file_gave_up");
    assert.equal(givenUp.length, 1);
    assert.equal(givenUp[0]!.ticket_id, ticketId);
    assert.equal(givenUp[0]!.trace_id, conversationId);
  } finally {
    capture.restore();
  }
});

// ---- 3. the span is never the cause of a second write ----------------------

test("a failing span write does not fail or duplicate the put", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-writer-spanlost");
  const ticketId = "T-a3b4c5d6";
  await enqueue(deps, entry(ticketId, conversationId, Date.now()));

  // Fail the span write once — the session's storage.put rejecting inside
  // recordSpan — and let the bucket put through: the outcome must stay a
  // success with exactly one object.
  deps.failSessionStatePuts(conversationId, 1);

  await deps.deliverWriterAlarm(ticketId);
  assert.equal(deps.caseFilePuts().length, 1);
  const state = deps.writerState(ticketId)!;
  assert.equal(state.pending, null);
  assert.ok(state.stored !== null);
});

// ---- 4. the call's own actor must not wait for the bucket (spec 31) --------

test("while the case-file put hangs, isVerifiedForParcel and a repeated ensureTicket answer", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-hang");
  const ticketId = await createTicket(deps, conversationId);

  // The hand-off is acknowledged at once: nothing pending on the session,
  // whose alarm has already returned before the bucket is touched.
  await deps.deliverSessionAlarm(conversationId);
  assert.equal(deps.sessionState(conversationId)!.pending_case_file, null);
  assert.equal(deps.sessionAlarmAt(conversationId), null);

  // The writer's put hangs. The session must still answer.
  deps.caseBucket.holdNextPuts = 1;
  const putRun = deps.deliverWriterAlarm(ticketId);
  try {
    const answered = await Promise.race([
      (async () => {
        const verified = await deps
          .session(conversationId)
          .isVerifiedForParcel("MP1001");
        const repeat = await deps
          .session(conversationId)
          .ensureTicket(Date.now(), {
            reason: "asked again",
            summary: "asked again",
            trace_url: traceUrlFor(conversationId),
          });
        return { verified, repeat };
      })(),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("session call blocked behind the put")), 500),
      ),
    ]);
    assert.equal(answered.verified, false);
    assert.equal(answered.repeat.created, false);
    assert.equal(answered.repeat.ticket_id, ticketId);
  } finally {
    deps.caseBucket.releasePuts();
    await putRun;
  }
  assert.equal(deps.caseFilePuts().length, 1);
});

// ---- 5. a crash between the ack and the clear still gives one object -------

test("a crash between the hand-off ack and the clear gives one object", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-crash-clear");
  const ticketId = await createTicket(deps, conversationId);

  // The clear fails after enqueue was acknowledged: the alarm dies mid-way,
  // the session entry survives, and the writer already holds its copy.
  deps.failSessionStatePuts(conversationId, 1);
  await assert.rejects(deps.deliverSessionAlarm(conversationId));
  assert.equal(
    deps.sessionState(conversationId)!.pending_case_file !== null,
    true,
    "the clear must not have committed",
  );
  assert.ok(deps.writerState(ticketId)!.pending !== null);

  // The writer stores the file once; the redelivered hand-off is
  // acknowledged idempotently (the marker is there) and clears the session.
  await deps.deliverWriterAlarm(ticketId);
  assert.equal(deps.caseFilePuts().length, 1);

  await deps.deliverSessionAlarm(conversationId);
  assert.equal(deps.sessionState(conversationId)!.pending_case_file, null);
  assert.equal(deps.caseFilePuts().length, 1); // still one object
  assert.equal(deps.sessionState(conversationId)!.ticket_id, ticketId);
});

test("a crash after the writer stored the file, before the session cleared, gives one object", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-crash-stored");
  const ticketId = await createTicket(deps, conversationId);
  const pending = deps.sessionState(conversationId)!.pending_case_file!;
  await deps.deliverSessionAlarm(conversationId);
  await deps.deliverWriterAlarm(ticketId);
  assert.equal(deps.caseFilePuts().length, 1);

  // Simulate the crash: the clear never committed, so the redelivered
  // alarm finds the entry and re-enqueues it.
  const state = deps.sessionState(conversationId)!;
  await deps.putSessionState(conversationId, { ...state, pending_case_file: pending });

  await deps.deliverSessionAlarm(conversationId);
  assert.equal(deps.caseFilePuts().length, 1); // still one object
  assert.equal(deps.sessionState(conversationId)!.pending_case_file, null);
  assert.equal(deps.writerState(ticketId)!.pending, null);
});

// ---- 6. a failed hand-off: retry with the same backoff ---------------------

test("a failed enqueue keeps the session entry and retries with the same backoff", async () => {  const capture = captureLogs();
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-handoff-retry");
  const ticketId = await createTicket(deps, conversationId);
  try {
    deps.failWriterEnqueues(ticketId, 1);
    await deps.deliverSessionAlarm(conversationId);

    // Kept in the session, one failed attempt counted, a retry soon.
    const pending = deps.sessionState(conversationId)!.pending_case_file;
    assert.ok(pending !== null);
    assert.equal(pending!.ticket_id, ticketId);
    assert.equal(pending!.attempts, 1);
    const retryAt = deps.sessionAlarmAt(conversationId);
    assert.ok(retryAt !== null);
    assert.ok(retryAt! > Date.now() + 4_500 && retryAt! < Date.now() + 5_500);
    assert.equal(deps.writerState(ticketId), null); // the writer never got it
    const handoffRetry = capture.lines.filter((l) => l.event === "case_file_handoff_retry");
    assert.equal(handoffRetry.length, 1);
    assert.equal(handoffRetry[0]!.ticket_id, ticketId);

    // The next hand-off is acknowledged, the entry cleared, the file written.
    await deps.deliverSessionAlarm(conversationId);
    assert.equal(deps.sessionState(conversationId)!.pending_case_file, null);
    assert.equal(deps.sessionAlarmAt(conversationId), null);
    await deps.deliverWriterAlarm(ticketId);
    assert.equal(deps.caseFilePuts().length, 1);
  } finally {
    capture.restore();
  }
});

test("a hand-off that stays unacknowledged past 24 h logs it as given up", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-handoff-giveup");
  const ticketId = await createTicket(deps, conversationId);
  try {
    // Age the pending entry past the 24 h window.
    const state = deps.sessionState(conversationId)!;
    await deps.putSessionState(conversationId, {
      ...state,
      pending_case_file: {
        ...state.pending_case_file!,
        created_at: Date.now() - CASE_FILE_MAX_AGE_MS - MIN,
      },
    });

    deps.failWriterEnqueues(ticketId, 1);
    await deps.deliverSessionAlarm(conversationId);

    // Cleared with nothing ever handed over, and no alarm left armed.
    assert.equal(deps.caseFilePuts().length, 0);
    assert.equal(deps.sessionState(conversationId)!.pending_case_file, null);
    assert.equal(deps.sessionAlarmAt(conversationId), null);
    assert.equal(deps.sessionState(conversationId)!.ticket_id, ticketId);
    assert.equal(deps.writerState(ticketId), null);

    const gaveUp = capture.lines.filter((l) => l.event === "case_file_handoff_gave_up");
    assert.equal(gaveUp.length, 1);
    assert.equal(gaveUp[0]!.ticket_id, ticketId);
    assert.equal(gaveUp[0]!.trace_id, conversationId);
  } finally {
    capture.restore();
  }
});

test("a failed setAlarm in enqueue keeps the session outbox, which retries and then delivers", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-outbox-strand");
  const ticketId = await createTicket(deps, conversationId);

  // The writer took the entry but could not arm its alarm: the enqueue
  // failed, so the session outbox keeps its entry and retries.
  deps.failWriterSetAlarms(ticketId, 1);
  await deps.deliverSessionAlarm(conversationId);
  assert.ok(deps.writerState(ticketId)!.pending !== null);
  assert.equal(deps.writerAlarmAt(ticketId), null);
  const pending = deps.sessionState(conversationId)!.pending_case_file;
  assert.ok(pending !== null);
  assert.equal(pending!.ticket_id, ticketId);
  assert.equal(pending!.attempts, 1);
  const retryAt = deps.sessionAlarmAt(conversationId)!;
  assert.ok(retryAt > Date.now() + 4_500 && retryAt! < Date.now() + 5_500);

  // The redelivered hand-off arms the writer's alarm, clears the session,
  // and the file is written once.
  await deps.deliverSessionAlarm(conversationId);
  assert.ok(deps.writerAlarmAt(ticketId) !== null);
  assert.equal(deps.sessionState(conversationId)!.pending_case_file, null);
  await deps.deliverWriterAlarm(ticketId);
  assert.equal(deps.caseFilePuts().length, 1);
  assert.equal(deps.sessionState(conversationId)!.ticket_id, ticketId);
});

// ---- 7. a redelivered hand-off must not deadlock with the span write -------

// One macrotask boundary: every microtask queued so far (the alarm handlers'
// progress up to their next real wait) has run when this resolves.
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("a redelivered hand-off does not deadlock with the writer's span write", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-deadlock");
  const ticketId = await createTicket(deps, conversationId);

  // The first hand-off is acknowledged, but the session dies before it
  // clears its entry — the alarm is redelivered while the writer is
  // mid-alarm.
  deps.failSessionStatePuts(conversationId, 1);
  await assert.rejects(deps.deliverSessionAlarm(conversationId));
  assert.ok(deps.writerState(ticketId)!.pending !== null);

  // The writer's alarm runs (holding its dispatch) with its put parked; the
  // redelivered hand-off then starts on the session and queues at the
  // writer. When the put lands, the writer's span write must not wait for
  // the session: awaited, it would queue behind the very hand-off that is
  // waiting for this writer's enqueue.
  deps.caseBucket.holdNextPuts = 1;
  const writerAlarmRun = deps.deliverWriterAlarm(ticketId);
  await tick(); // the writer's alarm is parked inside its put
  const sessionAlarmRun = deps.deliverSessionAlarm(conversationId);
  await tick(); // the redelivered hand-off is queued at the writer
  deps.caseBucket.releasePuts();
  await Promise.race([
    Promise.all([writerAlarmRun, sessionAlarmRun]),
    new Promise<never>((_resolve, reject) =>
      setTimeout(
        () => reject(new Error("deadlock: the hand-off and the span write wait on each other")),
        500,
      ),
    ),
  ]);

  // One object; the redelivered hand-off cleared the session; the span landed.
  assert.equal(deps.caseFilePuts().length, 1);
  assert.equal(deps.sessionState(conversationId)!.pending_case_file, null);
  assert.equal(deps.writerState(ticketId)!.pending, null);
  const spans = await deps.session(conversationId).trace();
  const span = spans!.at(-1)!;
  assert.equal(span.hop, "storage");
  assert.equal(span.outcome, "ok");
});
