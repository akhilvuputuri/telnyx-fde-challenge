// Spec 27 tests (assistant side, part 1): the care assistant. Its payload
// names it, gives it the slower model, its own distinct voice, telephony
// only, and an allowed_tools list of exactly the two tools a complaint
// needs; its flow is c_care (continue the conversation, get a one-line
// problem, create the ticket, read out the number, no false promises),
// c_goodbye and the shared hangup tool. The speaking/honesty rules and the
// goodbye line are shared with the main assistant from one source.

import test from "node:test";
import assert from "node:assert/strict";

import {
  ALL_TOOL_NAMES,
  ASSISTANT_NAME,
  BASE_INSTRUCTIONS,
  CARE_ALLOWED_TOOLS,
  CARE_ASSISTANT_NAME,
  CARE_INSTRUCTIONS,
  CARE_MODEL,
  CARE_VOICE,
  careAssistantPayload,
  HONESTY_RULES,
  MAIN_ALLOWED_TOOLS,
  SPEAKING_RULES,
} from "../config.ts";
import { GOODBYE_TEXT, N, buildCareFlow, buildCareNodes, CARE_NODES, buildNodes } from "../workflow.ts";
import { validateConversationFlow } from "../validate.ts";

function careNodeText(id: string): string {
  const node = buildCareNodes("<shared-tool-id>").find((n) => n.id === id);
  assert.ok(node !== undefined, `care node ${id} exists`);
  if (node.type === "speak") return node.message;
  assert.ok(node.type === "prompt", `care node ${id} must be speak or prompt`);
  return node.instructions;
}

test("the care assistant payload: exact name, slower model, distinct voice, telephony only", () => {
  const payload = careAssistantPayload("tool-x", "mcp-x");
  assert.equal(payload.name, CARE_ASSISTANT_NAME);
  assert.notEqual(CARE_ASSISTANT_NAME, ASSISTANT_NAME);
  assert.equal(CARE_MODEL, "zai-org/GLM-5.3");
  assert.deepEqual(payload.voice_settings, { voice: CARE_VOICE });
  assert.equal(CARE_VOICE, "Telnyx.Bayan.Amanda");
  assert.deepEqual(payload.enabled_features, ["telephony"]);
  assert.equal(payload.greeting, "");
  assert.deepEqual(payload.mcp_servers, [
    { id: "mcp-x", allowed_tools: ["create_escalation_ticket", "get_parcel_status"] },
  ]);
  assert.deepEqual(CARE_ALLOWED_TOOLS, ["create_escalation_ticket", "get_parcel_status"]);
});

test("the care assistant's instructions keep the shared rules and the care persona", () => {
  // The same text objects as the main assistant: shared, not copied.
  assert.ok(CARE_INSTRUCTIONS.includes(SPEAKING_RULES));
  assert.ok(CARE_INSTRUCTIONS.includes(HONESTY_RULES));
  assert.ok(BASE_INSTRUCTIONS.includes(SPEAKING_RULES));
  assert.ok(BASE_INSTRUCTIONS.includes(HONESTY_RULES));
  assert.match(CARE_INSTRUCTIONS, /care desk/i);
  assert.match(CARE_INSTRUCTIONS, /one question at a time/);
  assert.match(CARE_INSTRUCTIONS, /take ownership/);
  // The care desk can look up the parcel, but has no booking tools.
  assert.match(CARE_INSTRUCTIONS, /get_parcel_status/);
  assert.match(CARE_INSTRUCTIONS, /cannot book or change delivery windows/);
  // The booking rules belong to the main assistant only.
  assert.doesNotMatch(CARE_INSTRUCTIONS, /Booking rules/);
  // The promise rule lives in the shared honesty text, which care reuses.
  assert.ok(
    HONESTY_RULES.includes(
      "Promise a follow-up only when create_escalation_ticket returned a ticket number in this conversation",
    ),
  );
});

test("the care flow is c_care -> c_goodbye -> hangup, and passes offline validation", () => {
  const flow = buildCareFlow("<shared-tool-id>");
  assert.equal(flow.start_node_id, CARE_NODES.care);
  assert.deepEqual(
    flow.nodes.map((n) => n.id),
    [CARE_NODES.care, CARE_NODES.goodbye, CARE_NODES.hangup],
  );
  assert.deepEqual(
    validateConversationFlow(flow),
    [],
    "the care flow must pass the same offline checks as the main graph",
  );
});

test("c_care continues the conversation and creates the ticket without false promises", () => {
  const text = careNodeText(CARE_NODES.care);
  assert.match(text, /do not greet again/);
  assert.match(text, /do not re-ask/);
  assert.match(text, /one-line problem/);
  assert.match(text, /create_escalation_ticket/);
  assert.match(text, /ticket number/);
  assert.match(text, /digit by digit/);
  assert.match(text, /only then say a colleague will follow up/);
  assert.match(text, /no ticket was made/);
  assert.match(text, /ring back during opening hours/);
  assert.match(text, /Never invent a ticket number/);
});

test("the care goodbye speaks the shared goodbye text, then the shared hangup tool", () => {
  assert.equal(careNodeText(CARE_NODES.goodbye), GOODBYE_TEXT);
  const mainNodes = buildNodes("<shared-tool-id>");
  const mainGoodbye = mainNodes.find((n) => n.id === N.goodbye);
  assert.ok(mainGoodbye !== undefined && mainGoodbye.type === "speak");
  assert.equal(mainGoodbye.message, GOODBYE_TEXT);
  const hangup = buildCareNodes("<shared-tool-id>").find((n) => n.id === CARE_NODES.hangup);
  assert.ok(hangup !== undefined && hangup.type === "tool");
  assert.equal(hangup.shared_tool_id, "<shared-tool-id>");
});

test("the two allowed_tools lists together cover all six tools, no unknown names", () => {
  for (const name of [...MAIN_ALLOWED_TOOLS, ...CARE_ALLOWED_TOOLS]) {
    assert.ok((ALL_TOOL_NAMES as readonly string[]).includes(name), `unknown tool ${name}`);
  }
  const covered = new Set([...MAIN_ALLOWED_TOOLS, ...CARE_ALLOWED_TOOLS]);
  assert.deepEqual(
    [...covered].sort(),
    [...ALL_TOOL_NAMES].sort(),
    "the two lists must cover all six tools",
  );
});
