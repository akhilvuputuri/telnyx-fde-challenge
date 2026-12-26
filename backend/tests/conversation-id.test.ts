// Spec 14: carry the conversation id, reject unfilled placeholders.
//
// Telnyx sends no params._meta by default; the assistant's MCP-server
// extra_meta setting is what puts the conversation id (a UUID) there, and a
// variable with no value arrives as its literal text, e.g.
// "{{telnyx_end_user_target}}" over chat. Every _meta value (and every
// field the webhook reads) must go through the one helper in src/meta.ts:
// otherwise one chat conversation's verification would be recorded on a
// CallSession literally named "{{telnyx_conversation_id}}", shared by all
// callers, and a placeholder caller would touch a CallerProfile.

import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMcpPost } from "../src/mcp.ts";
import { handleVariablesWebhook } from "../src/webhook.ts";
import { usableValue, usableConversationId } from "../src/meta.ts";
import { captureLogs, makeFakeDeps, makeTestSigner, testUuid } from "./fakes.ts";

const PLACEHOLDER_CONVERSATION = "{{telnyx_conversation_id}}";
const PLACEHOLDER_CALLER = "{{telnyx_end_user_target}}";
const GOOD_CONVERSATION = testUuid("conversation-id-good");
const CALL_CONTROL_ID = "cc-not-a-uuid-1"; // no UUID rule for call_control_id

// ---- the helper itself ---------------------------------------------------

test("usableValue: non-strings, empty strings and placeholders are null", () => {
  assert.equal(usableValue(undefined), null);
  assert.equal(usableValue(null), null);
  assert.equal(usableValue(42), null);
  assert.equal(usableValue({}), null);
  assert.equal(usableValue(""), null);
  assert.equal(usableValue(PLACEHOLDER_CONVERSATION), null);
  assert.equal(usableValue("{{no_such_variable}}"), null);
  assert.equal(usableValue("half }} open"), null);
  assert.equal(usableValue("open {{ half"), null);
  assert.equal(usableValue("+65 9123 4501"), "+65 9123 4501");
  assert.equal(usableValue(CALL_CONTROL_ID), CALL_CONTROL_ID);
});

test("usableConversationId: usable value that must also be a UUID", () => {
  const measured = "cfc5aeac-1f7a-4ab9-82f3-58557c882cd6"; // what the probe saw
  assert.equal(usableConversationId(measured), measured);
  assert.equal(usableConversationId(measured.toUpperCase()), measured.toUpperCase());
  assert.equal(usableConversationId(GOOD_CONVERSATION), GOOD_CONVERSATION);
  assert.equal(usableConversationId(PLACEHOLDER_CONVERSATION), null);
  assert.equal(usableConversationId(""), null);
  assert.equal(usableConversationId("conv-demo"), null); // non-UUID
  assert.equal(usableConversationId(42), null);
});

// ---- through the real MCP path --------------------------------------------

function toolsCallRequest(params: Record<string, unknown>): Request {
  return new Request("https://parcel-hotline.example/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
  });
}

async function toolResultOf(res: Response): Promise<Record<string, unknown>> {
  assert.equal(res.status, 200);
  const payload = (await res.json()) as { result?: { content?: { text?: string }[] } };
  const text = payload.result?.content?.[0]?.text;
  assert.ok(text !== undefined);
  return JSON.parse(text) as Record<string, unknown>;
}

test("tools/call: a placeholder, empty or non-UUID conversation id gives no_conversation and never touches a CallSession", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  let sessionCalls = 0;
  const realSession = deps.session;
  deps.session = (conversationId: string) => {
    sessionCalls += 1;
    return realSession(conversationId);
  };
  try {
    for (const bad of [PLACEHOLDER_CONVERSATION, "", "conv-demo"]) {
      const res = await handleMcpPost(
        toolsCallRequest({
          name: "get_parcel_status",
          arguments: { tracking_number: "MP1001" },
          _meta: { telnyx_conversation_id: bad },
        }),
        deps,
        { ok: true },
        `req-spec14-${bad === "" ? "empty" : bad.slice(0, 12)}`,
      );
      const result = await toolResultOf(res);
      assert.equal(result["ok"], false, bad);
      assert.equal(result["reason"], "no_conversation", bad);
    }
    assert.equal(sessionCalls, 0);

    // Positive control: a usable UUID id does read the session actor (and
    // an unverified conversation is refused as not_verified, not missing).
    const res = await handleMcpPost(
      toolsCallRequest({
        name: "get_parcel_status",
        arguments: { tracking_number: "MP1001" },
        _meta: { telnyx_conversation_id: GOOD_CONVERSATION },
      }),
      deps,
      { ok: true },
      "req-spec14-good",
    );
    const result = await toolResultOf(res);
    assert.equal(result["reason"], "not_verified");
    assert.equal(sessionCalls, 1);
  } finally {
    capture.restore();
  }
});

test("tools/call: a placeholder caller never reaches CallerProfile", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  let profileCalls = 0;
  const realProfile = deps.profile;
  deps.profile = (digits: string) => {
    profileCalls += 1;
    return realProfile(digits);
  };
  try {
    const res = await handleMcpPost(
      toolsCallRequest({
        name: "verify_caller",
        arguments: { tracking_number: "MP1001", postcode: "520123" },
        _meta: {
          telnyx_conversation_id: GOOD_CONVERSATION,
          telnyx_end_user_target: PLACEHOLDER_CALLER,
        },
      }),
      deps,
      { ok: true },
      "req-spec14-caller",
    );
    const result = await toolResultOf(res);
    assert.equal(result["ok"], true);
    assert.equal(result["verified"], "yes");
    assert.equal(result["linked_to_caller"], false);
    assert.equal(profileCalls, 0);
  } finally {
    capture.restore();
  }
});

test("tools/call without any _meta is no_conversation and logs conversation_id_missing at error level", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  let sessionCalls = 0;
  const realSession = deps.session;
  deps.session = (conversationId: string) => {
    sessionCalls += 1;
    return realSession(conversationId);
  };
  try {
    const res = await handleMcpPost(
      toolsCallRequest({
        name: "get_parcel_status",
        arguments: { tracking_number: "MP1001" },
      }),
      deps,
      { ok: true },
      "req-spec14-missing",
    );
    const result = await toolResultOf(res);
    assert.equal(result["reason"], "no_conversation");
    assert.equal(sessionCalls, 0);

    const line = capture.lines.find((l) => l["event"] === "conversation_id_missing");
    assert.ok(line !== undefined, "conversation_id_missing was not logged");
    assert.equal(line["level"], "error");
    assert.equal(line["request_id"], "req-spec14-missing");
    assert.equal(line["tool"], "get_parcel_status");
    assert.equal(line["conversation_id"], null);

    // Other methods (here tools/list) never log it.
    assert.equal(
      capture.lines.filter((l) => l["event"] === "conversation_id_missing").length,
      1,
    );
  } finally {
    capture.restore();
  }
});

test("mcp_request and tool_call lines log conversation_id and call_control_id, null when absent", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  try {
    const res = await handleMcpPost(
      toolsCallRequest({
        name: "verify_caller",
        arguments: { tracking_number: "MP1001", postcode: "520123" },
        _meta: {
          telnyx_conversation_id: GOOD_CONVERSATION,
          telnyx_call_control_id: CALL_CONTROL_ID,
          telnyx_end_user_target: "+65 9999 0001",
        },
      }),
      deps,
      { ok: true },
      "req-spec14-logs",
    );
    await toolResultOf(res);

    const toolLine = capture.lines.find((l) => l["event"] === "tool_call");
    assert.ok(toolLine !== undefined);
    assert.equal(toolLine["conversation_id"], GOOD_CONVERSATION);
    assert.equal(toolLine["call_control_id"], CALL_CONTROL_ID);

    const reqLine = capture.lines.find(
      (l) => l["event"] === "mcp_request" && l["rpc_method"] === "tools/call",
    );
    assert.ok(reqLine !== undefined);
    assert.equal(reqLine["conversation_id"], GOOD_CONVERSATION);
    assert.equal(reqLine["call_control_id"], CALL_CONTROL_ID);
  } finally {
    capture.restore();
  }
});

test("a request with no ids logs conversation_id and call_control_id as null", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  try {
    const res = await handleMcpPost(
      new Request("https://parcel-hotline.example/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
      }),
      deps,
      { ok: true },
      "req-spec14-logs-null",
    );
    assert.equal(res.status, 200);
    const line = capture.lines.find(
      (l) => l["event"] === "mcp_request" && l["rpc_method"] === "tools/list",
    );
    assert.ok(line !== undefined);
    assert.equal(line["conversation_id"], null);
    assert.equal(line["call_control_id"], null);
  } finally {
    capture.restore();
  }
});

// ---- the webhook reads its fields through the same rules -------------------

const signer = makeTestSigner();

async function webhookVarsOf(
  deps: ReturnType<typeof makeFakeDeps>,
  payload: Record<string, unknown>,
): Promise<Record<string, string>> {
  const rawBody = JSON.stringify({
    data: { event_type: "dynamic_variables_resolved", payload },
  });
  const ts = Math.floor(Date.now() / 1000);
  const outcome = await handleVariablesWebhook(
    rawBody,
    { timestampHeader: String(ts), signatureHeader: signer.sign(ts, rawBody) },
    { requestId: "req-spec14-webhook", deps, publicKey: signer.publicKeyBase64 },
  );
  assert.equal(outcome.status, 200);
  return (outcome.body as { dynamic_variables: Record<string, string> }).dynamic_variables;
}

test("webhook: a non-UUID or placeholder conversation id reads as absent; call_control_id has no UUID rule", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  try {
    for (const bad of [PLACEHOLDER_CONVERSATION, "conv-webhook"]) {
      await webhookVarsOf(deps, {
        telnyx_end_user_target: "+65 8123 0001",
        call_control_id: CALL_CONTROL_ID,
        telnyx_conversation_id: bad,
      });
      const line = capture.lines.filter((l) => l["event"] === "webhook").pop();
      assert.ok(line !== undefined);
      assert.equal(line["conversation_id"], null, bad);
      assert.equal(line["call_control_id"], CALL_CONTROL_ID, bad);
    }

    // A UUID conversation id is kept and logged.
    await webhookVarsOf(deps, {
      telnyx_end_user_target: "+65 8123 0001",
      call_control_id: CALL_CONTROL_ID,
      telnyx_conversation_id: GOOD_CONVERSATION,
    });
    const line = capture.lines.filter((l) => l["event"] === "webhook").pop();
    assert.ok(line !== undefined);
    assert.equal(line["conversation_id"], GOOD_CONVERSATION);
    assert.equal(line["call_control_id"], CALL_CONTROL_ID);
  } finally {
    capture.restore();
  }
});

test("webhook: a placeholder end_user_target never reaches CallerProfile", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  let profileCalls = 0;
  const realProfile = deps.profile;
  deps.profile = (digits: string) => {
    profileCalls += 1;
    return realProfile(digits);
  };
  try {
    const vars = await webhookVarsOf(deps, {
      telnyx_end_user_target: PLACEHOLDER_CALLER,
      call_control_id: CALL_CONTROL_ID,
    });
    assert.equal(profileCalls, 0);
    // Safe defaults, exactly as when the profile actor is unreachable.
    assert.equal(vars.caller_known, "no");
    assert.equal(vars.first_name, "there");
    assert.equal(vars.open_tracking_number, "");
    assert.equal(vars.call_count, "1");
    const line = capture.lines.filter((l) => l["event"] === "webhook").pop();
    assert.ok(line !== undefined);
    assert.equal(line["degraded"], false);
  } finally {
    capture.restore();
  }
});
