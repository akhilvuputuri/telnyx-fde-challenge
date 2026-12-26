// Spec 16: list_delivery_slots must not offer the window the parcel is
// already booked in (found live: a caller was offered the window they
// already had), and the backend gains live metrics: a Metrics actor keeping
// per-minute buckets, recorded once per request after the response is
// ready (never awaited — the runtime types offer no waitUntil), surfaced at
// GET /metrics.json. Refusals are not errors.

import { test } from "node:test";
import assert from "node:assert/strict";
import { callTool } from "../src/tools.ts";
import { upcomingSlots } from "../src/slots.ts";
import { handleMcpPost } from "../src/mcp.ts";
import { handleVariablesWebhook } from "../src/webhook.ts";
import handler from "../src/index.ts";
import {
  HISTOGRAM_EDGES,
  aggregate,
  applyRecord,
  emptyMetrics,
  histogramIndex,
  minuteKey,
  percentile,
  purgeBuckets,
} from "../src/actors/metrics.ts";
import { MetricsRecorder, classifyToolResult, recordMetrics } from "../src/metrics.ts";
import type { MetricSample } from "../src/metrics.ts";
import {
  captureLogs,
  makeFakeDeps,
  makeTestSigner,
  testUuid,
  toolCtx,
} from "./fakes.ts";

type Deps = ReturnType<typeof makeFakeDeps>;

const NOW = Date.UTC(2026, 11, 26, 2, 0); // Sat 26 Dec 2026, 10:00 SGT
const MIN = 60_000;

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function verifyMP1002(
  deps: Deps,
  conversationId: string,
): Promise<void> {
  const verified = await callTool(
    toolCtx(deps, { conversationId }),
    "verify_caller",
    { tracking_number: "MP1002", postcode: "529776" },
  );
  assert.equal(verified.verified, "yes");
}

// ---- 1. the booked window is never offered again ----------------------------

interface ListResult {
  ok: boolean;
  say: string;
  current_slot_label?: string | null;
  slots: { slot_id: string; label: string; places_left: number }[];
}

async function listSlots(ctx: ReturnType<typeof toolCtx>): Promise<ListResult> {
  const listed = await callTool(ctx, "list_delivery_slots", {
    tracking_number: "MP1002",
  });
  assert.equal(listed.ok, true);
  return listed as unknown as ListResult;
}

test("the booked slot is omitted and up to three others are still offered", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-s16-list") });
  await verifyMP1002(deps, testUuid("conv-s16-list"));
  try {
    const first = await listSlots(ctx);
    assert.equal(first.current_slot_label, null); // nothing booked yet
    assert.doesNotMatch(first.say, /already booked/);

    const chosen = first.slots[0]!;
    assert.equal((await callTool(ctx, "hold_slot", {
      tracking_number: "MP1002",
      slot_id: chosen.slot_id,
    })).ok, true);
    assert.equal((await callTool(ctx, "confirm_reschedule", {
      tracking_number: "MP1002",
      slot_id: chosen.slot_id,
    })).ok, true);

    const second = await listSlots(ctx);

    // The window the parcel is already booked in is not offered…
    assert.equal(
      second.slots.some((s) => s.slot_id === chosen.slot_id),
      false,
    );
    // …but three OTHER windows still are.
    assert.equal(second.slots.length, 3);
    const expected = upcomingSlots(NOW, "west")
      .map((s) => s.slot_id)
      .filter((id) => id !== chosen.slot_id)
      .slice(0, 3);
    assert.deepEqual(
      second.slots.map((s) => s.slot_id),
      expected,
    );

    // The result carries the current window's label, and the say mentions it.
    assert.equal(second.current_slot_label, chosen.label);
    assert.match(second.say, new RegExp(`already booked for ${chosen.label}`));
    assert.match(second.say, /other delivery windows/);
  } finally {
    capture.restore();
  }
});

// ---- 2. buckets: roll-over, 60-minute expiry --------------------------------

const sample: MetricSample = { name: "mcp:x", ms: 5, error: false, refused: false };

test("samples a minute apart land in separate buckets; same-minute samples accumulate", () => {
  const state = applyRecord(emptyMetrics(), [sample], NOW);
  const key = String(minuteKey(NOW));
  assert.deepEqual(Object.keys(state.buckets), [key]);
  assert.equal(state.buckets[key]!["mcp:x"]!.count, 1);

  const nextMinute = applyRecord(state, [{ ...sample, ms: 20 }], NOW + MIN);
  const nextKey = String(minuteKey(NOW + MIN));
  assert.deepEqual(Object.keys(nextMinute.buckets).sort(), [key, nextKey].sort());
  assert.equal(nextMinute.buckets[key]!["mcp:x"]!.count, 1); // unchanged
  assert.equal(nextMinute.buckets[nextKey]!["mcp:x"]!.count, 1);

  const sameMinute = applyRecord(nextMinute, [sample], NOW + 90_000);
  assert.equal(sameMinute.buckets[nextKey]!["mcp:x"]!.count, 2); // accumulated
  assert.equal(sameMinute.buckets[nextKey]!["mcp:x"]!.histogram[0], 1); // the 5 ms
  assert.equal(sameMinute.buckets[nextKey]!["mcp:x"]!.histogram[1], 1); // the 20 ms
});

test("buckets expire after 60 minutes (and recording purges them too)", () => {
  const state = applyRecord(emptyMetrics(), [sample], NOW);
  const key = String(minuteKey(NOW));

  // Still within the hour: kept.
  assert.ok(purgeBuckets(state, NOW + 60 * MIN).buckets[key] !== undefined);

  // 61 minutes later: gone, including via applyRecord.
  assert.deepEqual(purgeBuckets(state, NOW + 61 * MIN).buckets, {});
  const reRecorded = applyRecord(state, [sample], NOW + 61 * MIN);
  assert.ok(reRecorded.buckets[key] === undefined);
});

// ---- 3. the latency histogram ------------------------------------------------

test("histogram edges and percentiles are deterministic", () => {
  // Bucket edges: [0,10) [10,25) [25,50) [100,250) ... and the open top one.
  assert.equal(histogramIndex(0), 0);
  assert.equal(histogramIndex(9), 0);
  assert.equal(histogramIndex(10), 1);
  assert.equal(histogramIndex(24), 1);
  assert.equal(histogramIndex(25), 2);
  assert.equal(histogramIndex(10000), HISTOGRAM_EDGES.length); // open bucket
  assert.equal(histogramIndex(10001), HISTOGRAM_EDGES.length);

  // Empty histograms have no percentiles.
  assert.equal(percentile(new Array(HISTOGRAM_EDGES.length + 1).fill(0), 0.5), null);

  // One 5 ms sample: p50 = p95 = the interpolated position (5).
  let state = applyRecord(emptyMetrics(), [{ ...sample, ms: 5 }], NOW);
  let counts = state.buckets[String(minuteKey(NOW))]!["mcp:x"]!;
  assert.equal(percentile(counts.histogram, 0.5), 5);
  assert.equal(percentile(counts.histogram, 0.95), 5);

  // Two samples, 3 ms and 30 ms: p50 in the first bucket, p95 in [25,50).
  state = applyRecord(emptyMetrics(), [
    { ...sample, ms: 3 },
    { ...sample, ms: 30 },
  ], NOW);
  counts = state.buckets[String(minuteKey(NOW))]!["mcp:x"]!;
  assert.equal(percentile(counts.histogram, 0.5), 5); // 0 + 0.5 * 10
  assert.equal(percentile(counts.histogram, 0.95), 38); // 25 + round(0.5 * 25)

  // Nine 100 ms samples and one 5 ms: p50 and p95 interpolate inside
  // [100,250) — a coarse histogram, but the answers are exact and stable.
  const spread: MetricSample[] = [
    { ...sample, ms: 5 },
    ...Array.from({ length: 9 }, () => ({ ...sample, ms: 100 })),
  ];
  state = applyRecord(emptyMetrics(), spread, NOW);
  counts = state.buckets[String(minuteKey(NOW))]!["mcp:x"]!;
  assert.equal(percentile(counts.histogram, 0.5), 158); // 100 + round(150 * 3.5/9)
  assert.equal(percentile(counts.histogram, 0.95), 242); // 100 + round(150 * 8.5/9)

  // Anything over the last edge lands in the open bucket and reports the
  // top finite edge as its lower bound.
  state = applyRecord(emptyMetrics(), [{ ...sample, ms: 20_000 }], NOW);
  counts = state.buckets[String(minuteKey(NOW))]!["mcp:x"]!;
  assert.equal(percentile(counts.histogram, 0.5), HISTOGRAM_EDGES[HISTOGRAM_EDGES.length - 1]);
});

// ---- 4. refusal versus error --------------------------------------------------

test("classifyToolResult: the spec's error kinds and only those", () => {
  // Errors.
  for (const reason of ["internal_error", "flags_unavailable", "no_conversation"]) {
    assert.deepEqual(classifyToolResult({ ok: false, reason }), {
      error: true,
      refused: false,
    });
  }
  // Business refusals: ok:false for any other reason is a refusal, not an
  // error…
  for (const reason of [
    "not_verified",
    "not_reschedulable",
    "invalid_input",
    "invalid_slot",
    "unknown_slot",
    "full",
    "hold_expired",
    "reschedule_disabled",
    "escalation_disabled",
  ]) {
    assert.deepEqual(classifyToolResult({ ok: false, reason }), {
      error: false,
      refused: true,
    });
  }
  // …and so is verify_caller's ok:true "no" (unknown parcel or wrong
  // postcode) and "locked".
  assert.deepEqual(classifyToolResult({ ok: true, verified: "no" }), {
    error: false,
    refused: true,
  });
  assert.deepEqual(classifyToolResult({ ok: true, verified: "locked" }), {
    error: false,
    refused: true,
  });
  // A plain success is neither.
  assert.deepEqual(classifyToolResult({ ok: true, verified: "yes" }), {
    error: false,
    refused: false,
  });
});

function mcpCall(
  name: string,
  args: Record<string, unknown>,
  conversationId: string | null,
): Request {
  return new Request("https://parcel-hotline.example/mcp", {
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
        ...(conversationId !== null
          ? { _meta: { telnyx_conversation_id: conversationId } }
          : {}),
      },
    }),
  });
}

test("refusal versus error, end to end: a real request records the right sample", async () => {
  const capture = captureLogs();

  // not_verified (business refusal) — dep actor calls succeeded.
  const deps = makeFakeDeps({ now: () => NOW });
  const rec = new MetricsRecorder();
  await handleMcpPost(
    mcpCall("get_parcel_status", { tracking_number: "MP1002" }, testUuid("conv-s16-refuse")),
    deps,
    { ok: true },
    "req-s16-refuse",
    rec,
  );
  const refusedSample = rec.snapshot().find((s) => s.name === "mcp:get_parcel_status")!;
  assert.deepEqual(
    { error: refusedSample.error, refused: refusedSample.refused },
    { error: false, refused: true },
  );
  assert.deepEqual(
    rec
      .snapshot()
      .filter((s) => s.name === "dep:actor")
      .map((s) => s.error),
    [false],
  );

  // A wrong postcode is a business refusal too, even though the tool
  // answers ok:true.
  const recPostcode = new MetricsRecorder();
  await handleMcpPost(
    mcpCall("verify_caller", {
      tracking_number: "MP1002",
      postcode: "000000",
    }, testUuid("conv-s16-postcode")),
    deps,
    { ok: true },
    "req-s16-postcode",
    recPostcode,
  );
  const verifySample = recPostcode.snapshot().find((s) => s.name === "mcp:verify_caller")!;
  assert.deepEqual(
    { error: verifySample.error, refused: verifySample.refused },
    { error: false, refused: true },
  );

  // An actor exception becomes internal_error: the tool's sample is an
  // error, and the failed dependency call is recorded as dep:actor error.
  const realParcel = deps.parcel;
  deps.parcel = (tracking: string) => ({
    ...realParcel(tracking),
    getView: () => Promise.reject(new Error("actor down")),
  });
  const conv = testUuid("conv-s16-error");
  await verifyMP1002(deps, conv);
  const recError = new MetricsRecorder();
  await handleMcpPost(
    mcpCall("get_parcel_status", { tracking_number: "MP1002" }, conv),
    deps,
    { ok: true },
    "req-s16-error",
    recError,
  );
  const toolSample = recError.snapshot().find((s) => s.name === "mcp:get_parcel_status")!;
  assert.equal(toolSample.error, true);
  assert.equal(toolSample.refused, false);
  assert.ok(recError.snapshot().some((s) => s.name === "dep:actor" && s.error));

  // flags_unavailable is an error (KV read fails on the tool path).
  const depsFlags = makeFakeDeps({
    now: () => NOW,
    flagsRead: () => {
      throw new Error("kv down");
    },
    backgroundFlags: false,
  });
  const convFlags = testUuid("conv-s16-flags");
  await verifyMP1002(depsFlags, convFlags);
  const recFlags = new MetricsRecorder();
  await handleMcpPost(
    mcpCall("hold_slot", {
      tracking_number: "MP1002",
      slot_id: "2026-12-29_am_west",
    }, convFlags),
    depsFlags,
    { ok: true },
    "req-s16-flags",
    recFlags,
  );
  const flagsSample = recFlags.snapshot().find((s) => s.name === "mcp:hold_slot")!;
  assert.equal(flagsSample.error, true); // flags_unavailable
  assert.ok(recFlags.snapshot().some((s) => s.name === "dep:kv" && s.error));

  // no_conversation is an error; a wrong bearer (401) is the
  // mcp:unauthorized refusal; a missing token (503, a 5xx) an error.
  const recNoConv = new MetricsRecorder();
  await handleMcpPost(
    mcpCall("get_parcel_status", { tracking_number: "MP1002" }, null),
    makeFakeDeps({ now: () => NOW }),
    { ok: true },
    "req-s16-noconv",
    recNoConv,
  );
  assert.deepEqual(
    (() => {
      const s = recNoConv.snapshot().find((x) => x.name === "mcp:get_parcel_status")!;
      return { error: s.error, refused: s.refused };
    })(),
    { error: true, refused: false },
  );

  const recAuth = new MetricsRecorder();
  await handleMcpPost(
    mcpCall("verify_caller", { tracking_number: "MP1002", postcode: "529776" }, null),
    makeFakeDeps({ now: () => NOW }),
    { ok: false, reason: "unauthorized" },
    "req-s16-401",
    recAuth,
  );
  const unauth = recAuth.snapshot().find((s) => s.name === "mcp:unauthorized")!;
  assert.deepEqual(
    { error: unauth.error, refused: unauth.refused },
    { error: false, refused: true },
  );
  const recToken = new MetricsRecorder();
  await handleMcpPost(
    mcpCall("verify_caller", { tracking_number: "MP1002", postcode: "529776" }, null),
    makeFakeDeps({ now: () => NOW }),
    { ok: false, reason: "mcp_token_not_configured" },
    "req-s16-503",
    recToken,
  );
  const unconfigured = recToken.snapshot().find((s) => s.name === "mcp:unauthorized")!;
  assert.deepEqual(
    { error: unconfigured.error, refused: unconfigured.refused },
    { error: true, refused: false },
  );

  capture.restore();
});

test("webhook: a rejected signature is a refusal, a degraded webhook is an error", async () => {
  const capture = captureLogs();
  const signer = makeTestSigner();
  const deps = makeFakeDeps(); // real clock: signature timestamps must be fresh

  // 401 (bad signature): refused, not an error.
  const rejected = new MetricsRecorder();
  const rawBody = JSON.stringify({
    data: {
      event_type: "dynamic_variables_resolved",
      payload: { telnyx_end_user_target: "+65 9123 4501" },
    },
  });
  let outcome = await handleVariablesWebhook(
    rawBody,
    { timestampHeader: String(Math.floor(Date.now() / 1000)), signatureHeader: "garbage" },
    { requestId: "req-s16-reject", deps, publicKey: signer.publicKeyBase64, metrics: rejected },
  );
  assert.equal(outcome.status, 401);
  assert.deepEqual(
    (() => {
      const s = rejected.snapshot().find((x) => x.name === "webhook:variables")!;
      return { error: s.error, refused: s.refused };
    })(),
    { error: false, refused: true },
  );

  // A degraded webhook (flags unreadable, profile fine) is an error.
  const degradedDeps = makeFakeDeps({
    flagsRead: () => {
      throw new Error("kv down");
    },
    backgroundFlags: false,
  });
  const degraded = new MetricsRecorder();
  const ts = Math.floor(Date.now() / 1000);
  outcome = await handleVariablesWebhook(
    rawBody,
    { timestampHeader: String(ts), signatureHeader: signer.sign(ts, rawBody) },
    { requestId: "req-s16-degraded", deps: degradedDeps, publicKey: signer.publicKeyBase64, metrics: degraded },
  );
  assert.equal(outcome.status, 200);
  assert.deepEqual(
    (() => {
      const s = degraded.snapshot().find((x) => x.name === "webhook:variables")!;
      return { error: s.error, refused: s.refused };
    })(),
    { error: true, refused: false },
  );
  // Both of its dependency calls were recorded too, with kv the error.
  assert.ok(degraded.snapshot().some((s) => s.name === "dep:kv" && s.error));
  assert.ok(degraded.snapshot().some((s) => s.name === "dep:actor" && !s.error));

  capture.restore();
});

// ---- 5. recording never delays or fails a response -----------------------------

test("a failing Metrics actor does not affect a tool result", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  deps.metrics = {
    record: () => Promise.reject(new Error("metrics actor down")),
    snapshot: () => Promise.reject(new Error("metrics actor down")),
  };
  const rec = new MetricsRecorder();
  try {
    // The tool call itself is unaffected: the actor is only contacted
    // after the response is ready, and never during it.
    const res = await handleMcpPost(
      mcpCall("verify_caller", {
        tracking_number: "MP1002",
        postcode: "529776",
      }, testUuid("conv-s16-fail")),
      deps,
      { ok: true },
      "req-s16-fail",
      rec,
    );
    assert.equal(res.status, 200);
    const payload = (await res.json()) as {
      result?: { content?: { text: string }[] };
    };
    const parsed = JSON.parse(payload.result!.content![0]!.text) as {
      ok: boolean;
      verified?: string;
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.verified, "yes");

    // The flush after the response is fire-and-forget: it logs the failure
    // instead of throwing, and the response was never delayed by it.
    recordMetrics(deps.metrics, rec.snapshot(), "req-s16-fail", NOW);
    await flush();
    const line = capture.lines.find((l) => l["event"] === "metrics_record_failed");
    assert.ok(line !== undefined, "no metrics_record_failed log line");
    assert.equal(line!["request_id"], "req-s16-fail");
    assert.equal(line!["error"], "metrics actor down");
    assert.equal(line!["samples"], rec.snapshot().length);

    // Empty sample sets never call the actor at all.
    const tracked = makeFakeDeps({ now: () => NOW });
    recordMetrics(tracked.metrics, [], "req-s16-empty", NOW);
    await flush();
    assert.equal(tracked.recordCalls().length, 0);

    // And a successful flush reaches the real actor exactly once, as one
    // record call carrying every sample of the request.
    recordMetrics(tracked.metrics, rec.snapshot(), "req-s16-once", NOW);
    await flush();
    assert.deepEqual(tracked.recordCalls(), [rec.snapshot()]);
    const logged = capture.lines.find((l) => l["event"] === "metrics_record");
    assert.ok(logged !== undefined);
  } finally {
    capture.restore();
  }
});

test("recordMetrics with a full set reaches the Metrics actor's buckets", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const samples: MetricSample[] = [
    { name: "webhook:variables", ms: 30, error: false, refused: false },
    { name: "mcp:verify_caller", ms: 5, error: false, refused: true },
    { name: "mcp:verify_caller", ms: 15, error: false, refused: true },
    { name: "dep:kv", ms: 60, error: false, refused: false },
    { name: "dep:actor", ms: 700, error: true, refused: false },
  ];
  try {
    recordMetrics(deps.metrics, samples, "req-s16-record", NOW);
    await flush();
    const state = deps.metricsState();
    assert.ok(state !== null);
    const bucket = state.buckets[String(minuteKey(NOW))]!;
    assert.equal(bucket["mcp:verify_caller"]!.count, 2);
    assert.equal(bucket["mcp:verify_caller"]!.refused, 2);
    assert.equal(bucket["mcp:verify_caller"]!.errors, 0);
    assert.equal(bucket["dep:actor"]!.errors, 1);
    assert.deepEqual(aggregate(state, NOW, 5 * MIN)["mcp:verify_caller"], {
      count: 2,
      errors: 0,
      refused: 2,
      p50: 5,  // a 5 ms and a 15 ms sample: rank 1 of 2 falls in [0,10)
      p95: 18, // rank 2 of 2 interpolates inside [10,25)
    });
  } finally {
    capture.restore();
  }
});

// ---- 6. GET /metrics.json ------------------------------------------------------

function envFor(deps: Deps): Env {
  return {
    METRICS: {
      idFromName: (name: string) => {
        assert.equal(name, "global"); // the single named instance
        return deps.metrics;
      },
    },
  } as unknown as Env;
}

test("/metrics.json: both windows, aggregate fields, no-store, no auth, aggregates only", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps(); // real clock: the route snapshots at deps.now()
  const now = Date.now();
  try {
    await deps.metrics.record(
      [
        { name: "webhook:variables", ms: 30, error: false, refused: false },
        { name: "mcp:verify_caller", ms: 15, error: false, refused: true },
        { name: "mcp:unauthorized", ms: 0, error: true, refused: false },
        { name: "dep:kv", ms: 60, error: false, refused: false },
        { name: "dep:actor", ms: 700, error: false, refused: false },
      ],
      now,
    );
    // A sample from 10 minutes ago: inside the 60-minute window, outside
    // the 5-minute one.
    await deps.metrics.record(
      [{ name: "mcp:old_tool", ms: 40, error: false, refused: false }],
      now - 10 * MIN,
    );

    const res = await handler.fetch(
      new Request("https://unit.test/metrics.json"),
      envFor(deps),
    );
    assert.equal(res.status, 200); // no auth was required
    assert.equal(res.headers.get("cache-control"), "no-store");

    const body = (await res.json()) as {
      last_5_minutes: Record<string, {
        count: number;
        errors: number;
        refused: number;
        p50: number | null;
        p95: number | null;
      }>;
      last_60_minutes: Record<string, unknown>;
    };

    assert.deepEqual(
      Object.keys(body.last_5_minutes).sort(),
      ["dep:actor", "dep:kv", "mcp:unauthorized", "mcp:verify_caller", "webhook:variables"],
    );
    assert.deepEqual(
      Object.keys(body.last_60_minutes).sort(),
      ["dep:actor", "dep:kv", "mcp:old_tool", "mcp:unauthorized", "mcp:verify_caller", "webhook:variables"],
    );

    const verify = body.last_5_minutes["mcp:verify_caller"]!;
    assert.deepEqual(
      { count: verify.count, errors: verify.errors, refused: verify.refused },
      { count: 1, errors: 0, refused: 1 },
    );
    assert.equal(verify.p50, 18); // a single 15 ms sample interpolates to 18
    assert.equal(verify.p95, 18);

    // Aggregates only: names and counts, never a phone, tracking number or id.
    const text = JSON.stringify(body);
    // Aggregates only: names and counts, never a phone, tracking number or id.
    assert.equal(text.includes("MP100"), false);
    assert.equal(text.includes("9123"), false);
    assert.equal(text.includes("req-"), false);

    // Non-GET methods answer 405.
    const notAllowed = await handler.fetch(
      new Request("https://unit.test/metrics.json", { method: "POST" }),
      envFor(deps),
    );
    assert.equal(notAllowed.status, 405);

    // A failing actor is a 503, and still never throws.
    const broken = makeFakeDeps();
    broken.metrics = {
      record: () => Promise.reject(new Error("no")),
      snapshot: () => Promise.reject(new Error("metrics actor down")),
    };
    const down = await handler.fetch(
      new Request("https://unit.test/metrics.json"),
      envFor(broken),
    );
    assert.equal(down.status, 503);
    assert.deepEqual(await down.json(), { error: "metrics_unavailable" });
  } finally {
    capture.restore();
  }
});
