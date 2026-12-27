// Spec 21: the reschedule switch must stop list_delivery_slots too (the
// flag now gates every rescheduling tool, verification still first), and
// the webhook log line must record the flag values exactly as they were
// sent plus where they came from.

import { test } from "node:test";
import assert from "node:assert/strict";
import { callTool } from "../src/tools.ts";
import { handleVariablesWebhook } from "../src/webhook.ts";
import { captureLogs, makeFakeDeps, makeTestSigner, testUuid, toolCtx } from "./fakes.ts";

type Deps = ReturnType<typeof makeFakeDeps>;

const NOW = Date.UTC(2026, 11, 26, 2, 0); // Sat 26 Dec 2026, 10:00 SGT

async function verifyMP1003(deps: Deps, conversationId: string): Promise<void> {
  const verified = await callTool(
    toolCtx(deps, { conversationId }),
    "verify_caller",
    { tracking_number: "MP1003", postcode: "820145" },
  );
  assert.equal(verified.verified, "yes");
}

// ---- 1. list_delivery_slots honours the reschedule flag ---------------------

test("1a. list_delivery_slots refuses when rescheduling is off, with no windows", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({
    now: () => NOW,
    flagsRead: () => JSON.stringify({ reschedule_enabled: false }),
    backgroundFlags: false,
  });
  const conv = testUuid("conv-s21-list-off");
  const ctx = toolCtx(deps, { conversationId: conv });
  await verifyMP1003(deps, conv);
  try {
    const listed = await callTool(ctx, "list_delivery_slots", {
      tracking_number: "MP1003",
    });
    assert.equal(listed.ok, false);
    assert.equal(listed.reason, "reschedule_disabled");
    assert.equal(listed.tracking_number, "MP1003");
    assert.equal("slots" in listed, false, "no windows may appear in the result");
    assert.match(String(listed.say), /rescheduling is temporarily unavailable/);
  } finally {
    capture.restore();
  }
});

test("1b. list_delivery_slots refuses when the flags cannot be read", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({
    now: () => NOW,
    flagsRead: () => {
      throw new Error("kv down");
    },
    backgroundFlags: false,
  });
  const conv = testUuid("conv-s21-list-unreadable");
  const ctx = toolCtx(deps, { conversationId: conv });
  await verifyMP1003(deps, conv);
  try {
    const listed = await callTool(ctx, "list_delivery_slots", {
      tracking_number: "MP1003",
    });
    assert.equal(listed.ok, false);
    assert.equal(listed.reason, "flags_unavailable");
    assert.equal("slots" in listed, false);
  } finally {
    capture.restore();
  }
});

test("1c. list_delivery_slots is unchanged when rescheduling is on", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const conv = testUuid("conv-s21-list-on");
  const ctx = toolCtx(deps, { conversationId: conv });
  await verifyMP1003(deps, conv);
  try {
    const listed = await callTool(ctx, "list_delivery_slots", {
      tracking_number: "MP1003",
    });
    assert.equal(listed.ok, true);
    const slots = listed.slots as { slot_id: string }[];
    assert.ok(slots.length > 0, "windows are still offered");
    assert.equal(listed.current_slot_label, null); // MP1003 has no booking yet
  } finally {
    capture.restore();
  }
});

test("1d. the verification check still comes before the flag check", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({
    now: () => NOW,
    flagsRead: () => JSON.stringify({ reschedule_enabled: false }),
    backgroundFlags: false,
  });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-s21-unverified") });
  try {
    const listed = await callTool(ctx, "list_delivery_slots", {
      tracking_number: "MP1003",
    });
    assert.equal(listed.ok, false);
    assert.equal(listed.reason, "not_verified", "an unverified caller is refused before the flag");
    assert.equal("slots" in listed, false);
  } finally {
    capture.restore();
  }
});

// ---- 2. the webhook log line carries the flags as sent and their source ------

const signer = makeTestSigner();

function webhookBody(): string {
  return JSON.stringify({
    data: {
      event_type: "dynamic_variables_resolved",
      payload: {
        telnyx_conversation_channel: "phone",
        telnyx_end_user_target: "+65 8123 4567",
        call_control_id: "37a7ac71-fc73-4c35-b03b-2b2f3b1a4e55",
      },
    },
  });
}

function signedHeaders(rawBody: string): { timestampHeader: string; signatureHeader: string } {
  const ts = Math.floor(Date.now() / 1000);
  return { timestampHeader: String(ts), signatureHeader: signer.sign(ts, rawBody) };
}

function webhookLine(capture: ReturnType<typeof captureLogs>): Record<string, unknown> {
  const line = capture.lines.find((l) => l["event"] === "webhook");
  assert.ok(line !== undefined, "no webhook log line");
  return line;
}

test("2a. the webhook log line records the flags as sent and their source", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({
    flagsRead: () =>
      JSON.stringify({ reschedule_enabled: false, escalation_enabled: true }),
    backgroundFlags: false,
  });
  try {
    const outcome = await handleVariablesWebhook(
      webhookBody(),
      signedHeaders(webhookBody()),
      { requestId: "req-s21-log", deps, publicKey: signer.publicKeyBase64 },
    );
    assert.equal(outcome.status, 200);
    const line = webhookLine(capture);
    assert.equal(line["reschedule_enabled"], "no"); // as sent in dynamic_variables
    assert.equal(line["escalation_enabled"], "yes");
    assert.equal(line["flags_source"], "kv");
  } finally {
    capture.restore();
  }
});

test("2b. a degraded webhook logs the safe defaults and source 'defaults'", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({
    flagsRead: () => {
      throw new Error("kv down");
    },
    backgroundFlags: false,
  });
  try {
    const outcome = await handleVariablesWebhook(
      webhookBody(),
      signedHeaders(webhookBody()),
      { requestId: "req-s21-degraded", deps, publicKey: signer.publicKeyBase64 },
    );
    assert.equal(outcome.status, 200);
    const line = webhookLine(capture);
    assert.equal(line["degraded"], true);
    assert.equal(line["reschedule_enabled"], "yes");
    assert.equal(line["escalation_enabled"], "yes");
    assert.equal(line["flags_source"], "defaults");
  } finally {
    capture.restore();
  }
});

test("2c. a rejected signature logs no flag values and no source", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  try {
    const outcome = await handleVariablesWebhook(
      webhookBody(),
      { timestampHeader: String(Math.floor(Date.now() / 1000)), signatureHeader: "garbage" },
      { requestId: "req-s21-reject", deps, publicKey: signer.publicKeyBase64 },
    );
    assert.equal(outcome.status, 401);
    const line = webhookLine(capture);
    assert.equal(line["outcome"], "rejected");
    assert.equal(line["reschedule_enabled"], null);
    assert.equal(line["escalation_enabled"], null);
    assert.equal(line["flags_source"], null);
  } finally {
    capture.restore();
  }
});
