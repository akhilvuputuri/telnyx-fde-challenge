// Spec 26: a case file in object storage for every ticket. The outbox lives
// in the CallSession: ensureTicket stores the pending case file in the same
// write as the ticket id and sets an alarm for now; the alarm hands the entry
// to the ticket's CaseWriter (spec 31), whose own alarm writes
// cases/<ticket_id>.json, clears the entry on success, and retries with
// backoff (5 s, 30 s, 2 min, then every 10 min, at most 24 h) before it
// gives up. The caller never waits for storage, and a storage outage never
// fails a ticket; one conversation holds at most one ticket and one stored
// file. Tests here deliver both alarms: the CallSession hand-off and the
// CaseWriter put.

import { test } from "node:test";
import assert from "node:assert/strict";
import { callTool } from "../src/tools.ts";
import {
  caseFileNextSchedule,
  caseFileRetryDelayMs,
  isTicketId,
  traceUrlFor,
  CASE_FILE_MAX_AGE_MS,
  CASE_FILE_RETRY_MS,
  CASE_FILE_RETRIES_MS,
  TRACE_REFERENCE_BASE_URL,
} from "../src/casefiles.ts";
import type { CaseFile } from "../src/casefiles.ts";
import { captureLogs, makeFakeDeps, testUuid, toolCtx } from "./fakes.ts";

type Deps = ReturnType<typeof makeFakeDeps>;

const MIN = 60_000;

// The tool path with default (wall-clock) deps: the give-up window anchors
// on the ticket's creation time, so these tests run with a live clock.
async function createTicket(deps: Deps, conversationId: string): Promise<string> {
  const result = await callTool(toolCtx(deps, { conversationId }), "create_escalation_ticket", {
    reason: "parcel delayed twice",
    summary: "Second delay this week, caller is upset",
  });
  assert.equal(result.ok, true);
  return result.ticket_id as string;
}

// ---- 1. the outbox: ticket + pending entry in one write, alarm for now ----

test("ensureTicket stores the ticket and a pending case file in one write, with an alarm for now", async () => {
  const deps = makeFakeDeps(); // wall clock
  const conversationId = testUuid("conv-s26-outbox");
  const startedAt = Date.now();
  const ticketId = await createTicket(deps, conversationId);
  assert.match(ticketId, /^T-[0-9a-f]{8}$/);
  assert.ok(isTicketId(ticketId));

  // The caller never waited for object storage: nothing was written there.
  assert.equal(deps.caseFilePuts().length, 0);

  const state = deps.sessionState(conversationId);
  assert.ok(state !== null);
  assert.equal(state!.ticket_id, ticketId);
  const pending = state!.pending_case_file;
  assert.ok(pending !== null);
  assert.deepEqual(
    {
      ticket_id: pending!.ticket_id,
      conversation_id: pending!.conversation_id,
      reason: pending!.reason,
      summary: pending!.summary,
      tracking_number: pending!.tracking_number,
      trace_url: pending!.trace_url,
      attempts: pending!.attempts,
    },
    {
      ticket_id: ticketId,
      conversation_id: conversationId,
      reason: "parcel delayed twice",
      summary: "Second delay this week, caller is upset",
      tracking_number: null,
      trace_url: traceUrlFor(conversationId),
      attempts: 0,
    },
  );
  assert.ok(pending!.created_at >= startedAt - 1_000 && pending!.created_at <= Date.now());
  // The alarm is set for now (the moment of creation).
  assert.ok(deps.sessionAlarmAt(conversationId) !== null);
});

test("a verified parcel is carried into the pending case file", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s26-verified");
  const verified = await callTool(toolCtx(deps, { conversationId }), "verify_caller", {
    tracking_number: "MP1002",
    postcode: "529776",
  });
  assert.equal(verified.verified, "yes");
  await createTicket(deps, conversationId);
  assert.equal(deps.sessionState(conversationId)!.pending_case_file!.tracking_number, "MP1002");
});

// ---- 2. the hand-off, then the writer's put: write the file, clear the entry

test("the hand-off clears the session entry, then the writer alarm writes the case file", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s26-alarm");
  try {
    const ticketId = await createTicket(deps, conversationId);

    // The hand-off: the session entry moves to the ticket's CaseWriter.
    await deps.deliverSessionAlarm(conversationId);
    assert.equal(deps.sessionState(conversationId)!.pending_case_file, null);
    assert.equal(deps.sessionAlarmAt(conversationId), null);
    assert.ok(deps.writerState(ticketId)!.pending !== null);
    assert.ok(deps.writerAlarmAt(ticketId) !== null);

    // The writer's alarm does the put.
    await deps.deliverWriterAlarm(ticketId);

    const stored = deps.caseObject(`cases/${ticketId}.json`);
    assert.ok(stored !== null);
    const file = JSON.parse(stored!) as CaseFile;
    assert.deepEqual(
      {
        ticket_id: file.ticket_id,
        conversation_id: file.conversation_id,
        reason: file.reason,
        summary: file.summary,
        tracking_number: file.tracking_number,
        trace_url: file.trace_url,
      },
      {
        ticket_id: ticketId,
        conversation_id: conversationId,
        reason: "parcel delayed twice",
        summary: "Second delay this week, caller is upset",
        tracking_number: null,
        trace_url: traceUrlFor(conversationId),
      },
    );
    assert.ok(!Number.isNaN(Date.parse(file.created_at)));

    const state = deps.sessionState(conversationId);
    assert.ok(state !== null);
    assert.equal(state!.pending_case_file, null);
    assert.equal(state!.ticket_id, ticketId); // the ticket is untouched
    assert.equal(deps.sessionAlarmAt(conversationId), null);
    assert.equal(deps.writerAlarmAt(ticketId), null);

    const lines = capture.lines.filter((l) => l.event === "case_file");
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.outcome, "ok");
    assert.equal(lines[0]!.trace_id, conversationId);
  } finally {
    capture.restore();
  }
});

test("the writer records a storage span on success, without any file content", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s26-span-ok");
  const ticketId = await createTicket(deps, conversationId);
  await deps.deliverSessionAlarm(conversationId);
  await deps.deliverWriterAlarm(ticketId);

  const spans = await deps.session(conversationId).trace();
  assert.ok(spans !== null);
  const span = spans!.at(-1)!;
  assert.equal(span.hop, "storage");
  assert.equal(span.name, "case_file");
  assert.equal(span.outcome, "ok");
  assert.equal(span.reason, null);
  assert.deepEqual(span.deps, [{ dep: "CASE_FILES.put", ms: span.deps[0]!.ms, outcome: "ok" }]);
  // No content: reason, summary and tracking number never reach the span.
  const text = JSON.stringify(span);
  for (const leak of ["parcel delayed twice", "Second delay", "MP100"]) {
    assert.equal(text.includes(leak), false, `span leaked ${leak}`);
  }
});

// ---- 3. a storage outage: keep, retry with backoff --------------------------

test("a failed write keeps the writer entry and retries with backoff, then succeeds", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s26-retry");
  const ticketId = await createTicket(deps, conversationId);
  await deps.deliverSessionAlarm(conversationId); // hand-off: the writer holds the entry

  deps.failCaseFilePuts(1);
  await deps.deliverWriterAlarm(ticketId);

  // Kept in the writer, with one failed attempt counted, and a retry scheduled soon.
  const pending = deps.writerState(ticketId)!.pending;
  assert.ok(pending !== null);
  assert.equal(pending!.ticket_id, ticketId);
  assert.equal(deps.writerState(ticketId)!.attempts, 1);
  const retryAt = deps.writerAlarmAt(ticketId);
  assert.ok(retryAt !== null);
  assert.ok(retryAt! > Date.now() + 4_500, `retry too soon: ${retryAt}`);
  assert.ok(retryAt! < Date.now() + 5_500, `retry too late: ${retryAt}`);

  // The failed attempt is spanned as an error, still without content.
  const failedSpan = (await deps.session(conversationId).trace())!.at(-1)!;
  assert.equal(failedSpan.outcome, "error");
  assert.deepEqual(failedSpan.deps, [
    { dep: "CASE_FILES.put", ms: failedSpan.deps[0]!.ms, outcome: "error" },
  ]);

  // The retry lands: one object, the entry cleared, the ticket intact.
  await deps.deliverWriterAlarm(ticketId);
  const puts = deps.caseFilePuts();
  assert.equal(puts.length, 1);
  assert.equal(puts[0]!.key, `cases/${ticketId}.json`);
  assert.equal(deps.writerState(ticketId)!.pending, null);
  assert.equal(deps.writerAlarmAt(ticketId), null);
  assert.equal(deps.sessionState(conversationId)!.ticket_id, ticketId);
});

// ---- 4. one ticket, one file: no double write ------------------------------

test("repeating the call makes no second ticket and no rewrite of the stored file", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s26-once");
  const first = await callTool(toolCtx(deps, { conversationId }), "create_escalation_ticket", {
    reason: "r1",
    summary: "s1",
  });
  const ticketId = first.ticket_id as string;
  const second = await callTool(toolCtx(deps, { conversationId }), "create_escalation_ticket", {
    reason: "r2",
    summary: "s2",
  });
  assert.equal(second.ok, true);
  assert.equal(second.created, false);
  assert.equal(second.ticket_id, ticketId);

  await deps.deliverSessionAlarm(conversationId);
  await deps.deliverWriterAlarm(ticketId);
  assert.equal(deps.caseFilePuts().length, 1);

  // Delivering the alarms again (the runtime may retry) changes nothing:
  // the entries are gone, so nothing is written and no alarm is left armed.
  await deps.deliverSessionAlarm(conversationId);
  await deps.deliverWriterAlarm(ticketId);
  assert.equal(deps.caseFilePuts().length, 1);
  assert.equal(deps.sessionAlarmAt(conversationId), null);
  assert.equal(deps.writerAlarmAt(ticketId), null);

  // And a repeat of the call still returns the same id.
  const third = await callTool(toolCtx(deps, { conversationId }), "create_escalation_ticket", {
    reason: "r3",
    summary: "s3",
  });
  assert.equal(third.ticket_id, ticketId);
  assert.equal(deps.caseFilePuts().length, 1);
});

// ---- 5. giving up after 24 h ------------------------------------------------

test("after 24 h of failures the writer logs it as given up and stops retrying", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s26-giveup");
  try {
    const ticketId = await createTicket(deps, conversationId);
    await deps.deliverSessionAlarm(conversationId); // the writer holds the entry

    // Age the writer's pending entry past the 24 h window.
    const state = deps.writerState(ticketId)!;
    await deps.putWriterState(ticketId, {
      ...state,
      pending: { ...state.pending!, created_at: Date.now() - CASE_FILE_MAX_AGE_MS - MIN },
    });

    deps.failCaseFilePuts(1);
    await deps.deliverWriterAlarm(ticketId);

    assert.equal(deps.caseFilePuts().length, 0); // never written
    assert.equal(deps.writerState(ticketId)!.pending, null);
    assert.equal(deps.writerAlarmAt(ticketId), null); // no retry left
    assert.equal(deps.sessionState(conversationId)!.ticket_id, ticketId);

    const givenUp = capture.lines.filter((l) => l.event === "case_file_gave_up");
    assert.equal(givenUp.length, 1);
    assert.equal(givenUp[0]!.ticket_id, ticketId);
    assert.equal(givenUp[0]!.trace_id, conversationId);
  } finally {
    capture.restore();
  }
});

// ---- 6. the schedule itself (pure) ------------------------------------------

test("the backoff is 5 s, 30 s, 2 min, then every 10 min", () => {
  assert.deepEqual([...CASE_FILE_RETRIES_MS], [5_000, 30_000, 120_000]);
  assert.equal(CASE_FILE_RETRY_MS, 10 * MIN);
  assert.equal(caseFileRetryDelayMs(0), 5_000);
  assert.equal(caseFileRetryDelayMs(1), 30_000);
  assert.equal(caseFileRetryDelayMs(2), 120_000);
  assert.equal(caseFileRetryDelayMs(3), CASE_FILE_RETRY_MS);
  assert.equal(caseFileRetryDelayMs(50), CASE_FILE_RETRY_MS);
});

test("a retry that would land past 24 h after creation is not scheduled", () => {
  const createdAt = 1_700_000_000_000;
  const late = createdAt + CASE_FILE_MAX_AGE_MS + 5_000;
  assert.deepEqual(caseFileNextSchedule(createdAt, 0, late), { giveUp: true });
  // A retry landing exactly at the 24 h mark is past it (>= is give-up).
  const edge = createdAt + CASE_FILE_MAX_AGE_MS;
  assert.deepEqual(caseFileNextSchedule(createdAt, 0, edge), { giveUp: true });
  // One millisecond earlier, the retry stands.
  const justInside = createdAt + CASE_FILE_MAX_AGE_MS - 1;
  const schedule = caseFileNextSchedule(createdAt, 0, justInside - 5_000);
  assert.deepEqual(schedule, { retryAt: createdAt + CASE_FILE_MAX_AGE_MS - 1 });
});

// ---- spec 30, item 1: the span/alarm must not erase a verification that lands
// during its storage wait -----------------------------------------------
// (Since spec 31 the wait belongs to the ticket's CaseWriter, so the
// session is free the whole time — the lost-update scenario is gone by
// construction; the tests keep guarding it.)

// Runs one writer-alarm delivery with the fake bucket's put parked, records a
// verification while it is parked, then settles the parked put with
// `settle` ("release" = success, "fail" = failure) and returns the state.
async function alarmWithInterleavedVerify(
  deps: Deps,
  conversationId: string,
  ticketId: string,
  settle: "release" | "fail",
): Promise<void> {
  await deps.deliverSessionAlarm(conversationId); // hand-off to the writer
  deps.caseBucket.holdNextPuts = 1;
  const putRun = deps.deliverWriterAlarm(ticketId);
  const verified = await callTool(toolCtx(deps, { conversationId }), "verify_caller", {
    tracking_number: "MP1002",
    postcode: "529776",
  });
  assert.equal(verified.verified, "yes");
  if (settle === "release") deps.caseBucket.releasePuts();
  else deps.caseBucket.failPuts();
  await putRun;
}

test("spec 30: a verification recorded while the case-file put is pending survives a successful alarm", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s30-lost-ok");
  const ticketId = await createTicket(deps, conversationId);

  await alarmWithInterleavedVerify(deps, conversationId, ticketId, "release");

  const state = deps.sessionState(conversationId)!;
  assert.equal(state.verified_parcel, "MP1002"); // not erased
  assert.equal(state.ticket_id !== null, true);
  assert.equal(state.pending_case_file, null); // handed off
  assert.equal(deps.caseFilePuts().length, 1);
});

test("spec 30: a verification recorded while the case-file put is pending survives a retrying alarm", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s30-lost-retry");
  const ticketId = await createTicket(deps, conversationId);

  await alarmWithInterleavedVerify(deps, conversationId, ticketId, "fail");

  const state = deps.sessionState(conversationId)!;
  assert.equal(state.verified_parcel, "MP1002"); // not erased
  assert.equal(state.pending_case_file, null); // already handed off
  const writerPending = deps.writerState(ticketId)!.pending;
  assert.ok(writerPending !== null);
  assert.equal(deps.writerState(ticketId)!.attempts, 1);
  const retryAt = deps.writerAlarmAt(ticketId);
  assert.ok(retryAt !== null);
  assert.ok(retryAt! > Date.now() + 4_500 && retryAt! < Date.now() + 5_500);

  // The retry lands and the verification is still there.
  await deps.deliverWriterAlarm(ticketId);
  const after = deps.sessionState(conversationId)!;
  assert.equal(after.verified_parcel, "MP1002");
  assert.equal(after.pending_case_file, null);
  assert.equal(deps.caseFilePuts().length, 1);
});

test("spec 30: a verification recorded while the case-file put is pending survives a give-up", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s30-lost-giveup");
  const ticketId = await createTicket(deps, conversationId);
  await deps.deliverSessionAlarm(conversationId); // the writer holds the entry
  const state0 = deps.writerState(ticketId)!;
  await deps.putWriterState(ticketId, {
    ...state0,
    pending: { ...state0.pending!, created_at: Date.now() - CASE_FILE_MAX_AGE_MS - MIN },
  });

  await alarmWithInterleavedVerify(deps, conversationId, ticketId, "fail");

  const state = deps.sessionState(conversationId)!;
  assert.equal(state.verified_parcel, "MP1002"); // not erased
  assert.equal(state.pending_case_file, null); // handed off earlier
  assert.equal(state.ticket_id, ticketId);
  assert.equal(deps.caseFilePuts().length, 0);
  assert.equal(deps.writerState(ticketId)!.pending, null); // given up, entry cleared
  assert.equal(capture.lines.filter((l) => l.event === "case_file_gave_up").length, 1);
  capture.restore();
});

// ---- spec 30, item 2: the span carries a fixed code, not the raw error ----

test("spec 30: a failed case-file write spans the fixed code storage_error, message only in the log", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s30-span");
  const ticketId = await createTicket(deps, conversationId);
  await deps.deliverSessionAlarm(conversationId); // hand-off
  // The fake's failure message names the bucket, like a real S3 error would.
  deps.caseBucket.failNextPuts = 1;
  await deps.deliverWriterAlarm(ticketId);

  const spans = (await deps.session(conversationId).trace())!;
  const span = spans.at(-1)!;
  assert.equal(span.outcome, "error");
  assert.equal(span.reason, "storage_error");
  // The trace page is public: the bucket name must not reach the spans.
  const text = JSON.stringify(spans);
  assert.equal(
    text.includes("merlion-parcel-casefiles-a8fbb8bc"),
    false,
    "span leaked the raw storage error",
  );

  // The message stays in the log line only.
  const retryLogs = capture.lines.filter((l) => l.event === "case_file_retry");
  assert.equal(retryLogs.length, 1);
  assert.match(String(retryLogs[0]!.error), /merlion-parcel-casefiles-a8fbb8bc/);
  assert.equal(retryLogs[0]!.trace_id, conversationId);
  capture.restore();
});

// ---- spec 30, item 3: a failed setAlarm must not strand the case file ----

test("spec 30: a repeated call re-arms the alarm when the case file is still pending and none is armed", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s30-strand");
  deps.failSessionSetAlarms(conversationId, 1);
  const ticketId = await createTicket(deps, conversationId);

  // The ticket is stored, but the alarm could not be scheduled: stranded.
  assert.equal(deps.sessionAlarmAt(conversationId), null);
  assert.equal(deps.caseFilePuts().length, 0);
  assert.equal(capture.lines.filter((l) => l.event === "case_file_alarm_failed").length, 1);

  // A repeated call re-arms the alarm for now (same ticket, no rewrite).
  const repeat = await callTool(toolCtx(deps, { conversationId }), "create_escalation_ticket", {
    reason: "still delayed",
    summary: "Caller asked again",
  });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.created, false);
  assert.equal(repeat.ticket_id, ticketId);
  assert.ok(deps.sessionAlarmAt(conversationId) !== null);
  // The queued entry is still the first call's.
  assert.equal(
    deps.sessionState(conversationId)!.pending_case_file!.reason,
    "parcel delayed twice",
  );

  // And the hand-off delivers the entry to the writer, which stores the file.
  await deps.deliverSessionAlarm(conversationId);
  await deps.deliverWriterAlarm(ticketId);
  assert.equal(deps.caseFilePuts().length, 1);
  assert.equal(deps.sessionState(conversationId)!.pending_case_file, null);
  assert.equal(deps.writerState(ticketId)!.pending, null);
  assert.equal(deps.sessionState(conversationId)!.ticket_id, ticketId);
  capture.restore();
});

test("spec 30: a repeated call does not disturb an armed retry alarm", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s30-rearm");
  const ticketId = await createTicket(deps, conversationId);
  await deps.deliverSessionAlarm(conversationId); // hand-off: the writer holds the entry
  deps.caseBucket.failNextPuts = 1;
  await deps.deliverWriterAlarm(ticketId); // failed -> writer retry armed
  const retryAt = deps.writerAlarmAt(ticketId);
  assert.ok(retryAt !== null);

  await callTool(toolCtx(deps, { conversationId }), "create_escalation_ticket", {
    reason: "again",
    summary: "again",
  });
  // The writer's retry alarm stands (not reset to now).
  assert.equal(deps.writerAlarmAt(ticketId), retryAt);
  assert.equal(deps.caseFilePuts().length, 0);
});
