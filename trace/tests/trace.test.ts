// Spec 25: pure helpers of the trace reference function — path parsing and
// timeline ordering — exercised directly.

import { test } from "node:test";
import assert from "node:assert/strict";
import { TRACE_ID_A } from "./fakes.ts";
import { inOrder, isFailure, parseTracePath, startOffsets } from "../src/trace.ts";
import type { TraceSpan } from "../src/trace.ts";

test("parseTracePath: .json suffix, bare path, non-trace paths", () => {
  assert.deepEqual(parseTracePath(`/trace/${TRACE_ID_A}.json`), {
    id: TRACE_ID_A,
    json: true,
  });
  assert.deepEqual(parseTracePath(`/trace/${TRACE_ID_A}`), {
    id: TRACE_ID_A,
    json: false,
  });
  // Uppercase hex is still a UUID, normalised to lowercase.
  const upper = TRACE_ID_A.toUpperCase();
  assert.deepEqual(parseTracePath(`/trace/${upper}.json`), { id: TRACE_ID_A, json: true });
  // A trace path with a segment that is not a UUID parses with a null id
  // (the route answers 400); not-a-trace paths parse as null.
  assert.deepEqual(parseTracePath("/trace/conv-demo.json"), { id: null, json: true });
  assert.deepEqual(parseTracePath("/trace/conv-demo"), { id: null, json: false });
  assert.deepEqual(parseTracePath("/trace/"), { id: null, json: false });
  assert.equal(parseTracePath("/trace"), null);
  assert.equal(parseTracePath("/health/liveness"), null);
});

test("inOrder sorts by start time, stable", () => {
  const a = span({ at: 300 });
  const b = span({ at: 100, name: "first" });
  const c = span({ at: 100, name: "second" });
  assert.deepEqual(inOrder([a, b, c]).map((s) => s.name), ["first", "second", "x"]);
});

test("startOffsets are relative to the earliest span", () => {
  const spans = [span({ at: 900 }), span({ at: 100 }), span({ at: 350 })];
  assert.deepEqual(startOffsets(spans), [800, 0, 250]);
});

test("isFailure marks error and degraded kinds, not business refusals", () => {
  assert.equal(isFailure(span({ outcome: "ok", reason: null })), false);
  assert.equal(isFailure(span({ outcome: "refused", reason: "not_verified" })), false);
  assert.equal(isFailure(span({ outcome: "error", reason: "internal_error" })), true);
  assert.equal(isFailure(span({ outcome: "degraded", reason: "flags_timeout" })), true);
});

function span(overrides: Partial<TraceSpan> = {}): TraceSpan {
  return {
    at: 0,
    hop: "mcp",
    name: "x",
    request_id: "req",
    outcome: "ok",
    reason: null,
    duration_ms: 1,
    deps: [],
    ...overrides,
  };
}
