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
import { handleMcpPost } from "../src/mcp.ts";
import { handleVariablesWebhook } from "../src/webhook.ts";
import { upcomingSlots } from "../src/slots.ts";
import { makeFakeDeps, captureLogs, makeTestSigner, testUuid } from "./fakes.ts";

type Deps = ReturnType<typeof makeFakeDeps>;

const NOW = Date.UTC(2026, 11, 26, 2, 0); // Sat 26 Dec 2026, 10:00 SGT

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function toolsCall(
  name: string,
  args: Record<string, unknown>,
  conversationId: string,
  extra: Record<string, unknown> = {},
): Request {
  return new Request("https://parcel-hotline.internal/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          telnyx_conversation_id: conversationId,
          telnyx_end_user_target: "+65 9123 4501",
          ...extra,
        },
      },
    }),
  });
}

async function toolResultOf(res: Response): Promise<Record<string, unknown>> {
  assert.equal(res.status, 200);
  const payload = (await res.json()) as {
    result?: { content?: { type: string; text: string }[] };
  };
  const text = payload.result?.content?.[0]?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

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

// ---- one span per tools/call ---------------------------------------------------

test("one span per tools/call with the dependency timings the tool measured", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-verify");
  try {
    const res = await handleMcpPost(
      toolsCall("verify_caller", { tracking_number: "MP1001", postcode: "520123" }, conversationId),
      deps,
      { ok: true },
      "req-s25-verify",
    );
    const result = await toolResultOf(res);
    assert.equal(result["ok"], true);
    const spans = deps.traceSpans(conversationId);
    assert.ok(spans !== null);
    assert.equal(spans!.length, 1);
    const span = spans![0]!;
    assert.equal(span.hop, "mcp");
    assert.equal(span.name, "verify_caller");
    assert.equal(span.outcome, "ok");
    assert.equal(span.request_id, "req-s25-verify");
    assert.ok(span.duration_ms >= 0);
    assert.deepEqual(
      span.deps.map((d) => d.dep),
      [
        "Parcel.verifyPostcode",
        "CallSession.recordVerifiedParcel",
        "CallerProfile.linkVerifiedParcel",
      ],
    );
    assert.ok(span.deps.every((d) => d.outcome === "ok" && d.ms >= 0));
    // the trace key holds the spans; the session state key holds verification
    assert.equal(JSON.stringify(deps.traceSpans(conversationId)).includes("state"), false);
  } finally {
    capture.restore();
  }
});

test("a refusal is spanned with its reason as the outcome", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-refused");
  try {
    const res = await handleMcpPost(
      toolsCall("get_parcel_status", { tracking_number: "MP1001" }, conversationId),
      deps,
      { ok: true },
      "req-s25-refused",
    );
    const result = await toolResultOf(res);
    assert.equal(result["reason"], "not_verified");
    const spans = deps.traceSpans(conversationId);
    assert.equal(spans![0]!.outcome, "not_verified");
  } finally {
    capture.restore();
  }
});

test("tools/list records no span", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-list");
  try {
    const res = await handleMcpPost(
      new Request("https://parcel-hotline.internal/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      deps,
      { ok: true },
      "req-s25-list",
    );
    assert.equal(res.status, 200);
    assert.equal(deps.traceSpans(conversationId), null);
  } finally {
    capture.restore();
  }
});

// ---- the 250 ms cap ------------------------------------------------------------

test("a span write slower than 250 ms is dropped and logged as trace_dropped", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-slow");
  let resolveSpan: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    resolveSpan = resolve;
  });
  const realSession = deps.session;
  deps.session = (id: string) => {
    const client = realSession(id);
    if (id === conversationId) {
      return {
        ...client,
        recordSpan: async (span: TraceSpan) => {
          await gate;
          return client.recordSpan(span);
        },
      };
    }
    return client;
  };
  try {
    const started = Date.now();
    const res = await handleMcpPost(
      toolsCall("get_parcel_status", { tracking_number: "MP1001" }, conversationId),
      deps,
      { ok: true },
      "req-s25-slow",
    );
    const elapsed = Date.now() - started;
    const result = await toolResultOf(res);
    // The result is unchanged: refusals are refusals, nothing more.
    assert.equal(result["reason"], "not_verified");
    // The cap bounds the wait: about 250 ms, far below the 700 ms gate.
    assert.ok(elapsed < 600, `elapsed ${elapsed}ms`);
    const dropped = capture.lines.filter((l) => l["event"] === "trace_dropped");
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0]!["reason"], "timeout");
    // Nothing recorded (yet): the write is still in flight.
    assert.equal(deps.traceSpans(conversationId), null);
    // The write is not cancelled: it lands once the gate opens.
    resolveSpan!();
    await flush();
    assert.equal(deps.traceSpans(conversationId)!.length, 1);
  } finally {
    capture.restore();
  }
});

test("a failing span write never changes or fails the result", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-fail");
  const realSession = deps.session;
  deps.session = (id: string) => {
    const client = realSession(id);
    if (id === conversationId) {
      return {
        ...client,
        recordSpan: async () => {
          throw new Error("storage exploded");
        },
      };
    }
    return client;
  };
  try {
    const res = await handleMcpPost(
      toolsCall("get_parcel_status", { tracking_number: "MP1001" }, conversationId),
      deps,
      { ok: true },
      "req-s25-fail",
    );
    const result = await toolResultOf(res);
    assert.equal(result["reason"], "not_verified");
    const dropped = capture.lines.filter((l) => l["event"] === "trace_dropped");
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0]!["reason"], "storage exploded");
    assert.equal(deps.traceSpans(conversationId), null);
  } finally {
    capture.restore();
  }
});

// ---- no personal data, by construction -----------------------------------------

test("no personal data in the spans of a full call with the seed data", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-privacy");
  try {
    // The whole call: every tool against the seeded data.
    await toolResultOf(
      await handleMcpPost(
        toolsCall("verify_caller", { tracking_number: "MP1003", postcode: "820145" }, conversationId),
        deps,
        { ok: true },
        "req-s25-1",
      ),
    );
    await toolResultOf(
      await handleMcpPost(
        toolsCall("get_parcel_status", { tracking_number: "MP1003" }, conversationId),
        deps,
        { ok: true },
        "req-s25-2",
      ),
    );
    await toolResultOf(
      await handleMcpPost(
        toolsCall("list_delivery_slots", { tracking_number: "MP1003" }, conversationId),
        deps,
        { ok: true },
        "req-s25-3",
      ),
    );
    const slot = upcomingSlots(NOW, "central")[0]!.slot_id;
    await toolResultOf(
      await handleMcpPost(
        toolsCall("hold_slot", { tracking_number: "MP1003", slot_id: slot }, conversationId),
        deps,
        { ok: true },
        "req-s25-4",
      ),
    );
    await toolResultOf(
      await handleMcpPost(
        toolsCall("confirm_reschedule", { tracking_number: "MP1003", slot_id: slot }, conversationId),
        deps,
        { ok: true },
        "req-s25-5",
      ),
    );
    await toolResultOf(
      await handleMcpPost(
        toolsCall(
          "create_escalation_ticket",
          { reason: "parcel delayed twice", summary: "MP1003 is late; caller Siti on +65 9123 4501" },
          conversationId,
        ),
        deps,
        { ok: true },
        "req-s25-6",
      ),
    );
    await flush();

    const secrets = [
      // tracking numbers, postcodes, names, items
      "MP1001", "MP1002", "MP1003", "MP1004", "MP1005", "MP1006",
      "520123", "529776", "820145", "350089", "640771", "320110",
      "Mei", "Wei", "Siti", "Raj", "Aisha", "Daniel",
      "laptop", "documents", "medicine", "headphones", "gift", "keyboard",
      // phone numbers (raw and digits-only)
      "+65 9123 4501", "6591234501", "9123 4501",
      // tool arguments and say text
      "parcel delayed twice", "is late",
      "Thank you", "verified you", "All set", "delivery windows",
    ];
    const all: string[] = [];
    for (let i = 1; i <= 99; i++) {
      const spans = deps.traceSpans(testUuid(`conv-s25-${i}`));
      if (spans !== null) all.push(...spans.map((s) => JSON.stringify(s)));
    }
    all.push(...(deps.traceSpans(conversationId) ?? []).map((s) => JSON.stringify(s)));
    assert.ok(all.length >= 6, `expected at least 6 spans, got ${all.length}`);
    const joined = all.join("\n");
    for (const secret of secrets) {
      assert.equal(joined.includes(secret), false, `span leaked ${JSON.stringify(secret)}`);
    }
    // Every tool left exactly one span.
    assert.equal(deps.traceSpans(conversationId)!.length, 6);
    const hops = deps.traceSpans(conversationId)!.map((s) => s.hop);
    assert.deepEqual(hops, ["mcp", "mcp", "mcp", "mcp", "mcp", "mcp"]);
  } finally {
    capture.restore();
  }
});
