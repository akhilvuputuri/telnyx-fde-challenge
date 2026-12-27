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
import type { PendingCaseFile } from "../src/casefiles.ts";
import { captureLogs, makeFakeDeps, testUuid } from "./fakes.ts";

type Deps = ReturnType<typeof makeFakeDeps>;

const MIN = 60_000;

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

test("a failed setAlarm at enqueue time strands the entry; a redelivered enqueue re-arms it", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s31-writer-strand");
  const ticketId = "T-5e6f7081";
  try {
    deps.failWriterSetAlarms(ticketId, 1);
    await enqueue(deps, entry(ticketId, conversationId, Date.now()));

    // The entry is stored, but no alarm is armed: nothing will deliver it.
    assert.equal(deps.writerAlarmAt(ticketId), null);
    assert.ok(deps.writerState(ticketId)!.pending !== null);
    assert.equal(capture.lines.filter((l) => l.event === "case_file_alarm_failed").length, 1);

    // The redelivered enqueue re-arms the alarm for now.
    await enqueue(deps, entry(ticketId, conversationId, Date.now()));
    assert.ok(deps.writerAlarmAt(ticketId) !== null);
  } finally {
    capture.restore();
  }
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
  const failedSpan = deps.traceSpans(conversationId)!.at(-1)!;
  assert.equal(failedSpan.hop, "storage");
  assert.equal(failedSpan.name, "case_file");
  assert.equal(failedSpan.outcome, "error");
  assert.equal(failedSpan.reason, "storage_error");
  assert.deepEqual(failedSpan.deps, [
    { dep: "CASE_FILES.put", ms: failedSpan.deps[0]!.ms, outcome: "error" },
  ]);

  await deps.deliverWriterAlarm(ticketId);
  const okSpan = deps.traceSpans(conversationId)!.at(-1)!;
  assert.equal(okSpan.outcome, "ok");
  assert.equal(okSpan.reason, null);

  // No content in any span.
  const text = JSON.stringify(deps.traceSpans(conversationId));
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
