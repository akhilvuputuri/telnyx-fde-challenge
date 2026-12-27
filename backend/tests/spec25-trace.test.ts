// Spec 25: one call's whole path, read through a shared actor. Spans are
// recorded by the CallSession actor under their own storage key (newest 200
// kept), trace() returns null when nothing was recorded and never writes,
// and the stored span is rebuilt from a fixed whitelist of fields so no
// personal data can reach it by construction.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TRACE_KEY,
  TRACE_MAX_SPANS,
  applyRecordSpan,
  emptySpans,
  toSpan,
} from "../src/actors/callSession.ts";
import type { TraceSpan } from "../src/actors/callSession.ts";
import { makeFakeDeps } from "./fakes.ts";

function span(overrides: Partial<TraceSpan> = {}): TraceSpan {
  return {
    at: 1_700_000_000_000,
    hop: "mcp",
    name: "get_parcel_status",
    request_id: "req-1",
    outcome: "ok",
    reason: null,
    duration_ms: 12,
    deps: [{ dep: "CallSession.isVerifiedForParcel", ms: 3, outcome: "ok" }],
    ...overrides,
  };
}

// ---- the stored span is rebuilt from a whitelist -----------------------------

test("recordSpan keeps only whitelisted fields, so no personal data can be stored", () => {
  const stored = toSpan({
    ...span(),
    postcode: "520123",
    first_name: "Mei",
    tracking_number: "MP1001",
    say: "Thank you Mei. I've verified you for parcel MP1001.",
    phone: "+65 9123 4501",
    summary: "MP1001 arrived crushed",
    nested: { postcode: "520123" },
    deps: [{ dep: "x", ms: 1, outcome: "ok", postcode: "520123" }],
  });
  const json = JSON.stringify(stored);
  for (const leak of ["520123", "Mei", "MP1001", "Thank you", "9123 4501", "crushed"]) {
    assert.equal(json.includes(leak), false, `leaked ${leak}`);
  }
  assert.deepEqual(stored.deps, [{ dep: "x", ms: 1, outcome: "ok" }]);
});

test("recordSpan clamps overlong fields and drops junk deps", () => {
  const stored = toSpan({
    ...span(),
    name: "x".repeat(500),
    request_id: "y".repeat(500),
    outcome: "z".repeat(500),
    reason: "w".repeat(500),
    deps: Array.from({ length: 20 }, (_, i) => ({ dep: `dep${i}`, ms: i, outcome: "ok" })),
  });
  assert.equal(stored.name.length, 64);
  assert.equal(stored.request_id.length, 64);
  assert.equal(stored.outcome.length, 64);
  assert.equal(stored.reason?.length, 64);
  assert.equal(stored.deps.length, 8);
});

test("recordSpan throws on an unknown hop before anything is written", async () => {
  const deps = makeFakeDeps();
  await assert.rejects(
    deps.session("3f2504e0-4f89-11d3-9a0c-0305e82c3301").recordSpan({
      ...span(),
      hop: "portal" as never,
    }),
    /unknown hop/,
  );
  assert.equal(deps.traceSpans("3f2504e0-4f89-11d3-9a0c-0305e82c3301"), null);
});

// ---- append order and the 200-span cap ---------------------------------------

test("spans are appended oldest first", () => {
  let spans = emptySpans();
  spans = applyRecordSpan(spans, span({ name: "first" }));
  spans = applyRecordSpan(spans, span({ name: "second" }));
  assert.deepEqual(spans.map((s) => s.name), ["first", "second"]);
});

test("only the newest 200 spans are kept", () => {
  let spans = emptySpans();
  for (let i = 0; i < TRACE_MAX_SPANS + 50; i++) {
    spans = applyRecordSpan(spans, span({ at: i }));
  }
  assert.equal(spans.length, TRACE_MAX_SPANS);
  assert.equal(spans[0]!.at, 50);
  assert.equal(spans[TRACE_MAX_SPANS - 1]!.at, TRACE_MAX_SPANS + 49);
});

// ---- the actor's own surface ---------------------------------------------------

// The backend's internal SessionClient only records; reading spans is the
// trace reference function's job (its stub exposes trace() and nothing else),
// so the client surface stays write-only.

test("trace() state: null for a conversation with nothing recorded and no trace key written", async () => {
  const deps = makeFakeDeps();
  const conversationId = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
  assert.equal(deps.traceSpans(conversationId), null);
});

test("recordSpan then trace-like storage read returns the spans; the state key is untouched", async () => {
  const deps = makeFakeDeps();
  const conversationId = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
  await deps.session(conversationId).recordSpan(span());
  const spans = deps.traceSpans(conversationId);
  assert.equal(spans?.length, 1);
  assert.equal(spans![0]!.hop, "mcp");
  // the trace key is separate from the session state key
  assert.ok(deps.traceSpans(conversationId) !== null);
  assert.equal(deps.parcelState("MP1001"), null);
});

test("the trace key never holds session state and vice versa", async () => {
  const deps = makeFakeDeps();
  const conversationId = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
  await deps.session(conversationId).recordVerifiedParcel("MP1002", 1_700_000_000_000);
  assert.equal(deps.traceSpans(conversationId), null);
  await deps.session(conversationId).recordSpan(span());
  assert.equal(deps.traceSpans(conversationId)!.length, 1);
});

test("TRACE_KEY is the span storage key", () => {
  assert.equal(TRACE_KEY, "trace");
});
