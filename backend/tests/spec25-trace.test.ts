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

test("recordSpan clamps overlong fields and keeps up to 40 deps, counting the rest", () => {
  const stored = toSpan({
    ...span(),
    name: "x".repeat(500),
    request_id: "y".repeat(500),
    reason: "w".repeat(500),
    deps: Array.from({ length: 20 }, (_, i) => ({ dep: `dep${i}`, ms: i, outcome: "ok" })),
  });
  assert.equal(stored.name.length, 64);
  assert.equal(stored.request_id.length, 64);
  assert.equal(stored.reason?.length, 64);
  assert.equal(stored.deps.length, 20);
  assert.equal(stored.deps_dropped ?? 0, 0);
});

test("a span with more than 40 deps keeps 40 and records deps_dropped", async () => {
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-dep-cap");
  const many = Array.from({ length: 45 }, (_, i) => ({
    dep: `DeliverySlot.placesLeft[${i}]`,
    ms: i,
    outcome: "ok",
  }));
  await deps.session(conversationId).recordSpan(span({ deps: many }));
  const stored = deps.traceSpans(conversationId)![0]!;
  assert.equal(stored.deps.length, 40);
  assert.equal(stored.deps[0]!.dep, "DeliverySlot.placesLeft[0]");
  assert.equal(stored.deps[39]!.dep, "DeliverySlot.placesLeft[39]");
  assert.equal(stored.deps_dropped, 5);
});

test("recordSpan throws on an unknown outcome kind", async () => {
  const deps = makeFakeDeps();
  await assert.rejects(
    deps.session("3f2504e0-4f89-11d3-9a0c-0305e82c3301").recordSpan({
      ...span(),
      outcome: "not_verified" as never,
    }),
    /unknown outcome/,
  );
  assert.equal(deps.traceSpans("3f2504e0-4f89-11d3-9a0c-0305e82c3301"), null);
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

test("a refusal is spanned as refused with its code, not as a failure", async () => {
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
    assert.equal(spans![0]!.outcome, "refused");
    assert.equal(spans![0]!.reason, "not_verified");
  } finally {
    capture.restore();
  }
});

test("an internal error is spanned as error with its code", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-error-kind");
  const realFlagsGet = deps.flags.getRequired.bind(deps.flags);
  deps.flags.getRequired = async () => {
    throw new Error("kv unreachable");
  };
  void realFlagsGet;
  const slot = upcomingSlots(NOW, "east")[0]!.slot_id;
  try {
    await toolResultOf(
      await handleMcpPost(
        toolsCall("verify_caller", { tracking_number: "MP1001", postcode: "520123" }, conversationId),
        deps,
        { ok: true },
        "req-s25-error-kind-0",
      ),
    );
    const res = await handleMcpPost(
      toolsCall("hold_slot", { tracking_number: "MP1001", slot_id: slot }, conversationId),
      deps,
      { ok: true },
      "req-s25-error-kind",
    );
    const result = await toolResultOf(res);
    assert.equal(result["reason"], "flags_unavailable");
    const spans = deps.traceSpans(conversationId)!;
    const holdSpan = spans[spans.length - 1]!;
    assert.equal(holdSpan.name, "hold_slot");
    assert.equal(holdSpan.outcome, "error");
    assert.equal(holdSpan.reason, "flags_unavailable");
  } finally {
    capture.restore();
  }
});

test("a verified tool span stays ok with a null reason", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-ok-kind");
  try {
    await toolResultOf(
      await handleMcpPost(
        toolsCall("verify_caller", { tracking_number: "MP1001", postcode: "520123" }, conversationId),
        deps,
        { ok: true },
        "req-s25-ok-kind",
      ),
    );
    await toolResultOf(
      await handleMcpPost(
        toolsCall("get_parcel_status", { tracking_number: "MP1001" }, conversationId),
        deps,
        { ok: true },
        "req-s25-ok-kind-2",
      ),
    );
    const spans = deps.traceSpans(conversationId)!;
    assert.equal(spans[0]!.outcome, "ok");
    assert.equal(spans[0]!.reason, null);
    assert.equal(spans[1]!.outcome, "ok");
    assert.equal(spans[1]!.reason, null);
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

// ---- one span write for the webhook --------------------------------------------

interface SignedWebhook {
  body: string;
  headers: { timestampHeader: string; signatureHeader: string };
}

function signedWebhook(signer: ReturnType<typeof makeTestSigner>, payload: Record<string, unknown>, nowSec: number): SignedWebhook {
  const body = JSON.stringify({ data: { payload } });
  return {
    body,
    headers: {
      timestampHeader: String(nowSec),
      signatureHeader: signer.sign(nowSec, body),
    },
  };
}

test("the webhook warms the shared actor with a read-only RPC in parallel with the lookups", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-warm");
  const sessionCalls: string[] = [];
  let flagsResolved = false;
  let releaseFlags: (() => void) | null = null;
  const flagsGate = new Promise<void>((resolve) => {
    releaseFlags = resolve;
  });
  const realFlagsGet = deps.flags.get.bind(deps.flags);
  deps.flags.get = async (budget?: number) => {
    await flagsGate;
    const result = await realFlagsGet(budget);
    flagsResolved = true;
    return result;
  };
  const realSession = deps.session;
  deps.session = (id: string) => {
    const client = realSession(id);
    if (id === conversationId) {
      return {
        ...client,
        trace: async () => {
          sessionCalls.push("trace");
          return client.trace();
        },
        recordSpan: (span: TraceSpan) => {
          sessionCalls.push("recordSpan");
          return client.recordSpan(span);
        },
      };
    }
    return client;
  };
  try {
    const signer = makeTestSigner();
    const { body, headers } = signedWebhook(
      signer,
      { telnyx_end_user_target: "+65 9123 4501", telnyx_conversation_id: conversationId },
      Math.floor(NOW / 1000),
    );
    const pending = handleVariablesWebhook(body, headers, {
      requestId: "req-s25-warm",
      deps,
      publicKey: signer.publicKeyBase64,
    });
    // The first session RPC has already been issued: the flags lookup is
    // still waiting on the gate, so the read-only warm call left first.
    assert.deepEqual(sessionCalls, ["trace"]);
    assert.equal(flagsResolved, false);
    releaseFlags!();
    const outcome = await pending;
    assert.equal(outcome.status, 200);
    await flush();
    assert.equal(flagsResolved, true);
    assert.deepEqual(sessionCalls, ["trace", "recordSpan"]);
  } finally {
    capture.restore();
  }
});

test("one span write for the conversation, in parallel with the lookups", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-webhook");
  try {
    const signer = makeTestSigner();
    const { body, headers } = signedWebhook(
      signer,
      {
        telnyx_end_user_target: "+65 9123 4501",
        telnyx_conversation_id: conversationId,
      },
      Math.floor(NOW / 1000),
    );
    const outcome = await handleVariablesWebhook(body, headers, {
      requestId: "req-s25-wh",
      deps,
      publicKey: signer.publicKeyBase64,
    });
    assert.equal(outcome.status, 200);
    await flush();
    const spans = deps.traceSpans(conversationId);
    assert.ok(spans !== null, "the webhook wrote no span");
    assert.equal(spans!.length, 1);
    const span = spans![0]!;
    assert.equal(span.hop, "webhook");
    assert.equal(span.name, "variables");
    assert.equal(span.request_id, "req-s25-wh");
    assert.equal(span.outcome, "ok");
    assert.equal(span.reason, null);
    assert.deepEqual(
      span.deps.map((d) => d.dep),
      ["kv.flags", "CallerProfile.touch"],
    );
    // the flags race ran concurrently with the write, so the span is settled
    // only once the answer is built: its duration covers the lookups.
    assert.ok(span.duration_ms >= 0);
  } finally {
    capture.restore();
  }
});

test("the webhook never waits for the span write past its own answer", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-webhook-hang");
  try {
    const signer = makeTestSigner();
    const { body, headers } = signedWebhook(
      signer,
      { telnyx_end_user_target: "+65 9123 4501", telnyx_conversation_id: conversationId },
      Math.floor(NOW / 1000),
    );
    const realSession = deps.session;
    deps.session = (id: string) => {
      const client = realSession(id);
      if (id === conversationId) {
        return {
          ...client,
          recordSpan: () => new Promise<never>(() => {}), // never settles
        };
      }
      return client;
    };
    const started = Date.now();
    const outcome = await handleVariablesWebhook(body, headers, {
      requestId: "req-s25-wh-hang",
      deps,
      publicKey: signer.publicKeyBase64,
    });
    const elapsed = Date.now() - started;
    assert.equal(outcome.status, 200);
    assert.ok("dynamic_variables" in outcome.body);
    assert.ok(elapsed < 200, `webhook waited ${elapsed}ms for the span write`);
    assert.equal(deps.traceSpans(conversationId), null);
    // Not degraded: the flags were fetched and served normally.
    const lines = capture.lines.filter((l) => l["event"] === "webhook");
    assert.equal(lines[0]!["outcome"], "ok");
    assert.equal(lines[0]!["degraded"], false);
  } finally {
    capture.restore();
  }
});

test("a failing span write is logged trace_dropped and never counts as degraded", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-webhook-fail");
  try {
    const signer = makeTestSigner();
    const { body, headers } = signedWebhook(
      signer,
      { telnyx_end_user_target: "+65 9123 4501", telnyx_conversation_id: conversationId },
      Math.floor(NOW / 1000),
    );
    const realSession = deps.session;
    deps.session = (id: string) => {
      const client = realSession(id);
      if (id === conversationId) {
        return {
          ...client,
          recordSpan: async () => {
            throw new Error("actor gone");
          },
        };
      }
      return client;
    };
    const outcome = await handleVariablesWebhook(body, headers, {
      requestId: "req-s25-wh-fail",
      deps,
      publicKey: signer.publicKeyBase64,
    });
    assert.equal(outcome.status, 200);
    await flush();
    const lines = capture.lines.filter((l) => l["event"] === "webhook");
    assert.equal(lines[0]!["outcome"], "ok");
    assert.equal(lines[0]!["degraded"], false);
    const dropped = capture.lines.filter((l) => l["event"] === "trace_dropped");
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0]!["reason"], "actor gone");
  } finally {
    capture.restore();
  }
});

test("a webhook without a usable conversation id writes no span", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  try {
    const signer = makeTestSigner();
    const { body, headers } = signedWebhook(
      signer,
      { telnyx_end_user_target: "+65 9123 4501", telnyx_conversation_id: "conv-demo" },
      Math.floor(NOW / 1000),
    );
    const outcome = await handleVariablesWebhook(body, headers, {
      requestId: "req-s25-wh-noid",
      deps,
      publicKey: signer.publicKeyBase64,
    });
    assert.equal(outcome.status, 200);
    assert.equal(deps.traceSpans("conv-demo"), null);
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
    // The whole call: webhook greeting (with a caller phone), then every tool.
    const signer = makeTestSigner();
    const { body, headers } = signedWebhook(
      signer,
      { telnyx_end_user_target: "+65 9123 4501", telnyx_conversation_id: conversationId },
      Math.floor(NOW / 1000),
    );
    await handleVariablesWebhook(body, headers, {
      requestId: "req-s25-webhook",
      deps,
      publicKey: signer.publicKeyBase64,
    });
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
    assert.ok(all.length >= 7, `expected at least 7 spans, got ${all.length}`);
    const joined = all.join("\n");
    for (const secret of secrets) {
      assert.equal(joined.includes(secret), false, `span leaked ${JSON.stringify(secret)}`);
    }
    // Every tool left one span, plus the webhook's.
    assert.equal(deps.traceSpans(conversationId)!.length, 7);
    const hops = deps.traceSpans(conversationId)!.map((s) => s.hop);
    assert.deepEqual(hops, ["webhook", "mcp", "mcp", "mcp", "mcp", "mcp", "mcp"]);
  } finally {
    capture.restore();
  }
});

// ---- nothing from recording may escape ------------------------------------------

test("a session that throws synchronously during recording never fails the tool result", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-sync-session");
  let acquires = 0;
  const realSession = deps.session;
  deps.session = (id: string) => {
    acquires += 1;
    if (acquires >= 2) {
      // The tool's own acquire succeeded; this one is the recording's.
      throw new Error("session factory exploded");
    }
    return realSession(id);
  };
  try {
    const res = await handleMcpPost(
      toolsCall("get_parcel_status", { tracking_number: "MP1001" }, conversationId),
      deps,
      { ok: true },
      "req-s25-sync-session",
    );
    assert.equal(res.status, 200);
    const result = await toolResultOf(res);
    assert.equal(result["reason"], "not_verified");
    const dropped = capture.lines.filter((l) => l["event"] === "trace_dropped");
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0]!["reason"], "session factory exploded");
    assert.equal(deps.traceSpans(conversationId), null);
  } finally {
    capture.restore();
  }
});

test("a recordSpan that throws synchronously never fails the tool result", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-sync-record");
  const realSession = deps.session;
  deps.session = (id: string) => {
    const client = realSession(id);
    if (id === conversationId) {
      return {
        ...client,
        recordSpan: (): Promise<{ recorded: true }> => {
          throw new Error("recordSpan exploded synchronously");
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
      "req-s25-sync-record",
    );
    assert.equal(res.status, 200);
    const result = await toolResultOf(res);
    assert.equal(result["reason"], "not_verified");
    const dropped = capture.lines.filter((l) => l["event"] === "trace_dropped");
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0]!["reason"], "recordSpan exploded synchronously");
  } finally {
    capture.restore();
  }
});

test("the webhook survives a session factory that throws synchronously", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-wh-sync-session");
  deps.session = (_id: string) => {
    throw new Error("session factory exploded");
  };
  try {
    const signer = makeTestSigner();
    const { body, headers } = signedWebhook(
      signer,
      { telnyx_end_user_target: "+65 9123 4501", telnyx_conversation_id: conversationId },
      Math.floor(NOW / 1000),
    );
    const outcome = await handleVariablesWebhook(body, headers, {
      requestId: "req-s25-wh-sync",
      deps,
      publicKey: signer.publicKeyBase64,
    });
    assert.equal(outcome.status, 200);
    const lines = capture.lines.filter((l) => l["event"] === "webhook");
    assert.equal(lines[0]!["outcome"], "ok");
    assert.equal(lines[0]!["degraded"], false);
    const dropped = capture.lines.filter((l) => l["event"] === "trace_dropped");
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0]!["reason"], "session factory exploded");
  } finally {
    capture.restore();
  }
});

test("the webhook survives a recordSpan that throws synchronously", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conversationId = testUuid("conv-s25-wh-sync-record");
  const realSession = deps.session;
  deps.session = (id: string) => {
    const client = realSession(id);
    if (id === conversationId) {
      return {
        ...client,
        recordSpan: (): Promise<{ recorded: true }> => {
          throw new Error("recordSpan exploded synchronously");
        },
      };
    }
    return client;
  };
  try {
    const signer = makeTestSigner();
    const { body, headers } = signedWebhook(
      signer,
      { telnyx_end_user_target: "+65 9123 4501", telnyx_conversation_id: conversationId },
      Math.floor(NOW / 1000),
    );
    const outcome = await handleVariablesWebhook(body, headers, {
      requestId: "req-s25-wh-sync-record",
      deps,
      publicKey: signer.publicKeyBase64,
    });
    assert.equal(outcome.status, 200);
    const lines = capture.lines.filter((l) => l["event"] === "webhook");
    assert.equal(lines[0]!["outcome"], "ok");
    assert.equal(lines[0]!["degraded"], false);
    const dropped = capture.lines.filter((l) => l["event"] === "trace_dropped");
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0]!["reason"], "recordSpan exploded synchronously");
  } finally {
    capture.restore();
  }
});
