// Spec 23: on every tools/call the flags read starts at the beginning,
// without waiting for it, and the flag gates await that same read — so a
// slow KV read overlaps the other dependency lookups (measured live: the
// read began only after they finished and added most of its ~2.4 s to
// list_delivery_slots). A tool that does not need flags neither waits for
// the read nor fails because of it, a rejected read never becomes an
// unhandled rejection, and the gate stays fail-closed.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { FlagsService } from "../src/flags.ts";
import { MetricsRecorder } from "../src/metrics.ts";
import { callTool } from "../src/tools.ts";
import { handleVariablesWebhook } from "../src/webhook.ts";
import { captureLogs, makeFakeDeps, makeTestSigner, testUuid, toolCtx } from "./fakes.ts";
import type { FakeDeps } from "./fakes.ts";

const NOW = Date.UTC(2026, 11, 27, 2, 0); // Sun 27 Dec 2026, 10:00 SGT
const signer = makeTestSigner();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function slowParcelReads(deps: FakeDeps, ms: number): FakeDeps {
  return {
    ...deps,
    parcel: (tracking: string) => {
      const client = deps.parcel(tracking);
      return {
        ...client,
        getView: async () => {
          await sleep(ms);
          return client.getView();
        },
      };
    },
  };
}

function webhookBody(target: string): string {
  return JSON.stringify({
    data: {
      event_type: "dynamic_variables_resolved",
      payload: {
        telnyx_conversation_channel: "phone_call",
        telnyx_end_user_target: target,
        call_control_id: "cc-spec-23",
      },
    },
  });
}

function signedHeaders(rawBody: string): { timestampHeader: string; signatureHeader: string } {
  const ts = Math.floor(Date.now() / 1000);
  return { timestampHeader: String(ts), signatureHeader: signer.sign(ts, rawBody) };
}

// ---- 1. the flags read overlaps the other lookups ----------------------------

test("1. a slow flags read and a slow parcel read overlap", async () => {
  const capture = captureLogs();
  // A real clock: the dep:kv timing comes out of deps.now().
  const base = makeFakeDeps({
    kvReadMs: 600, // the flags read: 600 ms
    flagsRead: () => JSON.stringify({ reschedule_enabled: true, escalation_enabled: true }),
    backgroundFlags: false,
  });
  const deps = slowParcelReads(base, 400); // the parcel read: 400 ms
  const conv = testUuid("conv-s23-overlap");
  const ctx = toolCtx(deps, { conversationId: conv });
  // Prime the session server-side, the way an earlier turn's verification did.
  await deps.session(conv).recordVerifiedParcel("MP1003", NOW);
  try {
    const startedAt = Date.now();
    const listed = await callTool(ctx, "list_delivery_slots", {
      tracking_number: "MP1003",
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(listed.ok, true, `list_delivery_slots failed: ${JSON.stringify(listed)}`);
    assert.ok((listed.slots as unknown[]).length > 0, "windows are offered");
    // Sequential (600 + 400 ms) would take ~1 s; overlapped the two fit in
    // roughly the slower read's length.
    assert.ok(elapsed < 950, `reads must overlap: took ${elapsed}ms`);
    // The shared read was measured whole, from tools/call start.
    const kv = capture.lines.find((l) => l["event"] === "dependency" && l["dep"] === "kv.flags");
    assert.ok(kv !== undefined, "no dep:kv log line");
    assert.ok((kv["duration_ms"] as number) >= 550, `the flags read really was 600 ms: ${JSON.stringify(kv)}`);
  } finally {
    capture.restore();
  }
});

// ---- 2. tools that need no flags wait for nothing -----------------------------

test("2. verify_caller succeeds while the flags read is still pending", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({
    now: () => NOW,
    kvReadMs: 600, // the flags read: still in flight when verification lands
    flagsRead: () => JSON.stringify({ reschedule_enabled: false, escalation_enabled: false }),
    backgroundFlags: false,
  });
  const ctx = toolCtx(deps, {
    conversationId: testUuid("conv-s23-noflags"),
    endUserTarget: "+65 9123 4501",
  });
  try {
    const startedAt = Date.now();
    const verified = await callTool(ctx, "verify_caller", {
      tracking_number: "MP1001",
      postcode: "520123",
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(verified.ok, true);
    assert.equal(verified.verified, "yes");
    // It must not have waited for the 600 ms read.
    assert.ok(elapsed < 400, `verify_caller must not wait for the flags read, took ${elapsed}ms`);
    assert.equal(verified.linked_to_caller, true);
    // The profile is keyed by the real phone digits, nothing else.
    assert.ok(deps.profileState("6591234501") !== null);
    assert.equal(deps.profileState(""), null);
  } finally {
    capture.restore();
  }
});

test("3. a web visitor's Telnyx name is not treated as a phone number", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const ctx = toolCtx(deps, {
    conversationId: testUuid("conv-s23-web"),
    endUserTarget: "gencred7pfC7pXqWz9BdK@sip.telnyx.com.au",
  });
  try {
    const verified = await callTool(ctx, "verify_caller", {
      tracking_number: "MP1001",
      postcode: "520123",
    });
    assert.equal(verified.verified, "yes");
    assert.equal(verified.linked_to_caller, false, "a web visitor gets no caller profile");
    assert.equal(deps.profileState(""), null);
  } finally {
    capture.restore();
  }
});

test("4. the webhook greets a web visitor as unknown, with no scraped profile", async () => {
  const capture = captureLogs();
  // A real clock: the signature timestamp must line up with it.
  const deps = makeFakeDeps();
  try {
    const outcome = await handleVariablesWebhook(
      webhookBody("gencred7pfC7pXqWz9BdK@sip.telnyx.com.au"),
      signedHeaders(webhookBody("gencred7pfC7pXqWz9BdK@sip.telnyx.com.au")),
      { requestId: "req-s23-webhook", deps, publicKey: signer.publicKeyBase64 },
    );
    assert.equal(outcome.status, 200);
    const body = outcome.body as {
      dynamic_variables: Record<string, string>;
    };
    assert.equal(body.dynamic_variables.caller_known, "no");
    assert.equal(body.dynamic_variables.first_name, "there");
    const line = capture.lines.find((l) => l["event"] === "webhook");
    assert.ok(line !== undefined);
    assert.equal(line["caller_masked"], "", "no digits may be scraped from the target");
    assert.equal(line["caller_known"], false);
  } finally {
    capture.restore();
  }
});

// ---- 3. the gate stays fail-closed --------------------------------------------

test("5. a gate awaiting the shared read still refuses when the read cannot be served", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({
    now: () => NOW,
    flagsRead: () => {
      throw new Error("kv down");
    },
    backgroundFlags: false,
  });
  const conv = testUuid("conv-s23-failclosed");
  await deps.session(conv).recordVerifiedParcel("MP1003", NOW);
  try {
    const listed = await callTool(
      toolCtx(deps, { conversationId: conv }),
      "list_delivery_slots",
      { tracking_number: "MP1003" },
    );
    assert.equal(listed.ok, false);
    assert.equal(listed.reason, "flags_unavailable", "the gate must refuse, not silently enable");
    assert.equal("slots" in listed, false);
  } finally {
    capture.restore();
  }
});

test("6. a rejected flags read never becomes an unhandled rejection", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const rejecting = {
    getRequired: () => Promise.reject(new Error("flags read exploded")),
  } as unknown as FlagsService;
  const wired = { ...deps, flags: rejecting };
  const seen: unknown[] = [];
  const onUnhandled = (err: unknown) => seen.push(err);
  process.on("unhandledRejection", onUnhandled);
  try {
    const verified = await callTool(
      toolCtx(wired, { conversationId: testUuid("conv-s23-reject") }),
      "verify_caller",
      { tracking_number: "MP1001", postcode: "520123" },
    );
    assert.equal(verified.verified, "yes");
    // Let the event loop turn: any unhandled rejection would fire by now.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, [], "the rejected read was pre-handled by the tools/call");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    capture.restore();
  }
});

test("7. an instant flags read is logged with its own duration, not the gate's wait", async () => {
  const capture = captureLogs();
  // The flags read resolves at once (a fast KV answer); only the parcel read
  // is slow. The dep:kv metric, its log line and kvMs must all say the read's
  // own duration — near 0 — not the parcel lookup it happened to overlap.
  const rec = new MetricsRecorder();
  const base = makeFakeDeps();
  const deps = slowParcelReads(base, 400);
  const conv = testUuid("conv-s23-instant-kv");
  const ctx = toolCtx(deps, { conversationId: conv, metrics: rec });
  await deps.session(conv).recordVerifiedParcel("MP1003", NOW);
  try {
    const startedAt = Date.now();
    const listed = await callTool(ctx, "list_delivery_slots", {
      tracking_number: "MP1003",
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(listed.ok, true, `list_delivery_slots failed: ${JSON.stringify(listed)}`);
    assert.ok(elapsed >= 380, `the parcel read must still have run: took ${elapsed}ms`);
    const sample = rec.snapshot().find((s) => s.name === "dep:kv");
    assert.ok(sample !== undefined, "no dep:kv metric sample");
    assert.ok(
      sample.ms < 50,
      `dep:kv metric must be the read's own duration, got ${sample.ms}ms`,
    );
    const kv = capture.lines.find(
      (l) => l["event"] === "dependency" && l["dep"] === "kv.flags",
    );
    assert.ok(kv !== undefined, "no dep:kv log line");
    assert.ok(
      (kv["duration_ms"] as number) < 50,
      `kv log duration must be the read's own, got ${String(kv["duration_ms"])}ms`,
    );
    assert.ok(
      ctx.kvMs < 50,
      `kvMs must be the read's own duration, got ${ctx.kvMs}ms`,
    );
  } finally {
    capture.restore();
  }
});
