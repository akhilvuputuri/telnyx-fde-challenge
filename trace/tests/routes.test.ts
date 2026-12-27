// Spec 25: the trace reference function. Not a UUID answers 400 without
// touching the shared actor; an unknown conversation answers 404; a known
// conversation answers with the spans as JSON or as an HTML timeline that
// escapes everything and refreshes every 3 s.

import { test } from "node:test";
import assert from "node:assert/strict";
import handler from "../src/index.ts";
import { TRACE_ID_A, captureLogs, makeStubBinding, span } from "./fakes.ts";
import type { TraceSpan } from "../src/trace.ts";

const req = (path: string, method = "GET"): Request =>
  new Request(`https://parcel-trace.internal${path}`, { method });

const jsonOf = async (res: Response): Promise<Record<string, unknown>> =>
  (await res.json()) as Record<string, unknown>;

test("not a UUID: 400 without touching the shared actor", async () => {
  const capture = captureLogs();
  const binding = makeStubBinding();
  try {
    for (const path of ["/trace/conv-demo.json", "/trace/not-a-uuid", "/trace/"]) {
      const res = await handler.fetch(req(path), binding.env());
      assert.equal(res.status, 400, path);
      assert.equal(binding.calls().length, 0, path);
    }
    // 400 for both content types, with the same message.
    const bad = await jsonOf(await handler.fetch(req("/trace/conv-demo.json"), binding.env()));
    assert.equal(bad["error"], "not a UUID");
    assert.ok(binding.calls().length === 0);
  } finally {
    capture.restore();
  }
});

test("unknown conversation: 404", async () => {
  const capture = captureLogs();
  const binding = makeStubBinding();
  try {
    const resJson = await handler.fetch(req(`/trace/${TRACE_ID_A}.json`), binding.env());
    assert.equal(resJson.status, 404);
    assert.deepEqual(await jsonOf(resJson), { error: "unknown trace" });
    const resHtml = await handler.fetch(req(`/${"trace"}/${TRACE_ID_A}`), binding.env());
    assert.equal(resHtml.status, 404);
    const html = await resHtml.text();
    assert.match(html, /Nothing recorded/);
    assert.match(html, /http-equiv="refresh" content="3"/);
  } finally {
    capture.restore();
  }
});

test("JSON: the spans of one conversation, trace_id included, never cached", async () => {
  const capture = captureLogs();
  const binding = makeStubBinding();
  binding.setTrace(TRACE_ID_A, [span(), span({ name: "verify_caller", hop: "mcp" })]);
  try {
    const res = await handler.fetch(req(`/trace/${TRACE_ID_A}.json`), binding.env());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = (await jsonOf(res)) as {
      trace_id: string;
      spans: { hop: string; name: string }[];
    };
    assert.equal(body.trace_id, TRACE_ID_A);
    assert.equal(body.spans.length, 2);
    assert.deepEqual(
      body.spans.map((s) => s.name),
      ["get_parcel_status", "verify_caller"],
    );
    // The read reached the shared actor exactly once.
    assert.deepEqual(binding.calls(), [TRACE_ID_A]);
  } finally {
    capture.restore();
  }
});

test("HTML: hops in order with start offsets, durations, deps and failures marked", async () => {
  const capture = captureLogs();
  const binding = makeStubBinding();
  binding.setTrace(TRACE_ID_A, [
    span({
      at: 1_793_385_600_000,
      hop: "webhook",
      name: "variables",
      outcome: "ok",
      duration_ms: 9,
      deps: [{ dep: "kv.flags", ms: 4, outcome: "ok" }],
    }),
    span({
      at: 1_793_385_600_800,
      hop: "mcp",
      name: "hold_slot",
      outcome: "internal_error",
      reason: "actor gone",
      duration_ms: 120,
      deps: [
        { dep: "DeliverySlot.hold", ms: 100, outcome: "ok" },
        { dep: "Parcel.assignSlot", ms: 10, outcome: "error" },
      ],
    }),
  ]);
  try {
    const res = await handler.fetch(req(`/trace/${TRACE_ID_A}`), binding.env());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
    const html = await res.text();
    // hops in order: the webhook span first, its offset +0.
    const webhookIdx = html.indexOf("webhook");
    const holdIdx = html.indexOf("hold_slot");
    assert.ok(webhookIdx !== -1 && holdIdx !== -1 && webhookIdx < holdIdx);
    assert.match(html, /\+0 ms/);
    assert.match(html, /\+800 ms/);
    assert.match(html, /FAIL/);
    assert.match(html, /internal_error/);
    assert.match(html, /reason: actor gone/);
    assert.match(html, /Parcel\.assignSlot &mdash; error/);
    assert.match(html, /DeliverySlot\.hold &mdash; ok &mdash; 100 ms/);
    // auto-refresh for the live demo
    assert.match(html, /http-equiv="refresh" content="3"/);
  } finally {
    capture.restore();
  }
});

test("kinds: ok stays plain, refusals are neutral with their code, errors and degraded fail", async () => {
  const capture = captureLogs();
  const binding = makeStubBinding();
  const fetchOne = async (only: TraceSpan): Promise<string> => {
    binding.setTrace(TRACE_ID_A, [only]);
    const res = await handler.fetch(req(`/trace/${TRACE_ID_A}`), binding.env());
    assert.equal(res.status, 200);
    return await res.text();
  };
  try {
    const ok = await fetchOne(span({ outcome: "ok", reason: null }));
    assert.equal(ok.includes("FAIL"), false, "ok must not fail");

    const refused = await fetchOne(span({ outcome: "refused", reason: "not_verified" }));
    assert.equal(refused.includes("FAIL"), false, "a refusal is not a failure");
    assert.match(refused, /refused/);
    assert.match(refused, /not_verified/);

    const degraded = await fetchOne(span({ outcome: "degraded", reason: "flags_timeout" }));
    assert.match(degraded, /FAIL/);
    assert.match(degraded, /degraded/);

    const error = await fetchOne(span({ outcome: "error", reason: "internal_error" }));
    assert.match(error, /FAIL/);
  } finally {
    capture.restore();
  }
});

test("HTML: everything is escaped, so a hostile span renders inert", async () => {
  const capture = captureLogs();
  const binding = makeStubBinding();
  // Entity strings are built by concatenation so nothing on the way in can
  // unescape them back into markup.
  const lt = "&" + "lt;";
  const gt = "&" + "gt;";
  const quot = "&" + "quot;";
  binding.setTrace(TRACE_ID_A, [
    span({
      name: `<script>alert("x")</script>`,
      reason: `<img src=x onerror=alert(1)>`,
      deps: [{ dep: `<b>bold</b>`, ms: 1, outcome: `<script>` }],
    }),
  ]);
  try {
    const res = await handler.fetch(req(`/trace/${TRACE_ID_A}`), binding.env());
    const html = await res.text();
    for (const raw of ["<script>", "<img", "<b>"]) {
      assert.equal(html.includes(raw), false, `raw ${raw} in html`);
    }
    assert.ok(html.includes(`${lt}script${gt}alert(${quot}x${quot})`));
    assert.ok(html.includes(`${lt}img src=x onerror=alert(1)${gt}`));
    assert.ok(html.includes(`${lt}b${gt}bold${lt}/b${gt}`));
  } finally {
    capture.restore();
  }
});

test("a span that dropped dependencies says so", async () => {
  const capture = captureLogs();
  const binding = makeStubBinding();
  binding.setTrace(TRACE_ID_A, [
    span({
      outcome: "ok",
      reason: null,
      deps: [{ dep: "kv.flags", ms: 1, outcome: "ok" }],
      deps_dropped: 5,
    }),
  ]);
  try {
    const res = await handler.fetch(req(`/trace/${TRACE_ID_A}`), binding.env());
    const html = await res.text();
    assert.match(html, /5 more dependencies dropped/);
  } finally {
    capture.restore();
  }
});

test("edges: wrong method, unknown path, index page, health endpoints", async () => {
  const capture = captureLogs();
  const binding = makeStubBinding();
  try {
    assert.equal((await handler.fetch(req(`/trace/${TRACE_ID_A}`, "POST"), binding.env())).status, 405);
    assert.equal((await handler.fetch(req("/nope"), binding.env())).status, 404);
    assert.equal((await handler.fetch(req("/health/liveness"), binding.env())).status, 200);
    assert.equal((await handler.fetch(req("/health/readiness"), binding.env())).status, 200);
    assert.equal(
      (await handler.fetch(req("/health/readiness"), binding.env({ CALL_TRACE: undefined }))).status,
      503,
    );
    const index = await (await handler.fetch(req("/"), binding.env())).text();
    assert.match(index, /read-only/);
    assert.match(index, /shared CallSession actor/);
    assert.equal(binding.calls().length, 0);
  } finally {
    capture.restore();
  }
});

test("every response logs one JSON object with ts, level, event, request_id, duration_ms", async () => {
  const capture = captureLogs();
  const binding = makeStubBinding();
  binding.setTrace(TRACE_ID_A, [span()]);
  try {
    await handler.fetch(req(`/trace/${TRACE_ID_A}.json`), binding.env());
    await handler.fetch(req("/trace/nope.json"), binding.env());
    const requests = capture.lines.filter((l) => l["event"] === "request");
    assert.equal(requests.length, 2);
    for (const line of requests) {
      assert.equal(typeof line["ts"], "string");
      assert.equal(line["level"], "info");
      assert.equal(typeof line["request_id"], "string");
      assert.equal(typeof line["duration_ms"], "number");
      assert.equal(typeof line["status"], "number");
    }
  } finally {
    capture.restore();
  }
});

test("the index page renders its <conversation id> placeholder escaped", async () => {
  const capture = captureLogs();
  const binding = makeStubBinding();
  try {
    const html = await (await handler.fetch(req("/"), binding.env())).text();
    assert.equal(html.includes("<conversation"), false, "raw placeholder in index page");
    assert.ok(html.includes("&" + "lt;conversation id&" + "gt;"));
    assert.ok(html.includes("/trace/"));
  } finally {
    capture.restore();
  }
});
