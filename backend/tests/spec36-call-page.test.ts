// Spec 36, the /call page: static HTML with the Telnyx browser widget. The
// page is built from the seed table (not retyped) and nothing from a request
// ever enters it. The route-level tests through the function's fetch handler
// live in the same file, in the section at the end.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HOTLINE_ASSISTANT_ID,
  WIDGET_VERSION,
  callPageHtml,
  escapeHtml,
} from "../src/callPage.ts";
import { SEEDS } from "../src/seed.ts";
import handler from "../src/index.ts";
import { captureLogs } from "./fakes.ts";

// ---- the page ------------------------------------------------------------

test("the page contains the assistant id exactly once, inside the widget element", () => {
  const html = callPageHtml();
  assert.equal(html.split(HOTLINE_ASSISTANT_ID).length - 1, 1);
  assert.ok(
    html.includes(`<telnyx-ai-agent agent-id="${HOTLINE_ASSISTANT_ID}"></telnyx-ai-agent>`),
    "the one occurrence sits in the widget element",
  );
});

test("the widget script is the pinned version, never @latest", () => {
  const html = callPageHtml();
  assert.ok(
    html.includes(
      `<script async src="https://unpkg.com/@telnyx/ai-agent-widget@${WIDGET_VERSION}"></script>`,
    ),
  );
  assert.ok(!html.includes("@latest"));
});

test("every seed tracking number appears with its postcode", () => {
  const html = callPageHtml();
  for (const seed of SEEDS) {
    assert.ok(
      html.includes(`<td>${seed.tracking_number}</td><td>${seed.postcode}</td>`),
      `expected a table row for ${seed.tracking_number} with its postcode`,
    );
  }
});

test("the page has no template placeholders and no secret values", () => {
  const html = callPageHtml();
  assert.ok(!html.includes("{{"));
  for (const name of ["MCP_TOKEN", "TELNYX_PUBLIC_KEY"]) {
    const value = process.env[name];
    if (value !== undefined && value.length > 0) {
      assert.ok(!html.includes(value), `${name} must never reach the page`);
    }
  }
});

// ---- the escape helper ------------------------------------------------------

test("the escape helper turns <, >, &, quote and apostrophe into entities", () => {
  // built from its char code so no source file ever carries a literal entity
  const A = String.fromCharCode(38);
  assert.equal(escapeHtml("<"), `${A}lt;`);
  assert.equal(escapeHtml(">"), `${A}gt;`);
  assert.equal(escapeHtml("&"), `${A}amp;`);
  assert.equal(escapeHtml('"'), `${A}quot;`);
  assert.equal(escapeHtml("'"), `${A}#39;`);
  assert.equal(
    escapeHtml(`<b class='x'>&</b>`),
    `${A}lt;b class=${A}#39;x${A}#39;${A}gt;${A}amp;${A}lt;/b${A}gt;`,
  );
});

// ---- through the function's fetch handler -----------------------------------

test("through the fetch handler: GET /call is 200 HTML with no-store", async () => {
  const capture = captureLogs();
  const env = {} as unknown as Env;
  try {
    const ok = await handler.fetch(new Request("https://unit.test/call"), env);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.ok((await ok.text()).startsWith("<!doctype html>"));
  } finally {
    capture.restore();
  }
});

test("through the fetch handler: POST /call is 405, GET /health still ok", async () => {
  const capture = captureLogs();
  const env = {} as unknown as Env;
  try {
    const notAllowed = await handler.fetch(
      new Request("https://unit.test/call", { method: "POST" }),
      env,
    );
    assert.equal(notAllowed.status, 405);
    assert.deepEqual(await notAllowed.json(), { error: "method not allowed" });

    const health = await handler.fetch(new Request("https://unit.test/health"), env);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
  } finally {
    capture.restore();
  }
});

test("through the fetch handler: /call logs the usual request line", async () => {
  const capture = captureLogs();
  const env = {} as unknown as Env;
  try {
    await handler.fetch(new Request("https://unit.test/call"), env);
    const lines = capture.lines.filter((l) => l.event === "request" && l.path === "/call");
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.method, "GET");
    assert.equal(lines[0]!.status, 200);
    assert.ok(typeof lines[0]!.request_id === "string");
    assert.ok(typeof lines[0]!.duration_ms === "number");
  } finally {
    capture.restore();
  }
});
