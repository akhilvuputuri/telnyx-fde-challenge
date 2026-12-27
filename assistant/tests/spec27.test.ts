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
  CARE_ASSISTANT_ID_PLACEHOLDER,
  CARE_ASSISTANT_NAME,
  CARE_INSTRUCTIONS,
  CARE_MODEL,
  CARE_VOICE,
  assistantPayload,
  careAssistantPayload,
  HONESTY_RULES_CARE,
  HONESTY_RULES_MAIN,
  MAIN_ALLOWED_TOOLS,
  MODEL,
  SPEAKING_RULES,
} from "../config.ts";
import {
  ESCALATE_AFTER_SECS,
  GOODBYE_TEXT,
  N,
  buildCareFlow,
  buildCareNodes,
  CARE_NODES,
  buildConversationFlow,
  buildEdges,
  buildNodes,
  type FlowEdge,
} from "../workflow.ts";
import { validateConversationFlow, validateToolScoping } from "../validate.ts";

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
  // The spec's zai-org/GLM-5.3 was rejected live with a 422 ("Model
  // zai-org/GLM-5.3 is not available for AI Assistants"); a regression here
  // would fail the deploy again before anything is saved.
  assert.equal(CARE_MODEL, "zai-org/GLM-5.2");
  assert.notEqual(CARE_MODEL, "zai-org/GLM-5.3");
  assert.notEqual(CARE_MODEL, MODEL);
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
  assert.ok(CARE_INSTRUCTIONS.includes(HONESTY_RULES_CARE));
  assert.ok(BASE_INSTRUCTIONS.includes(SPEAKING_RULES));
  assert.ok(BASE_INSTRUCTIONS.includes(HONESTY_RULES_MAIN));
  // The shared bullets themselves appear verbatim in both instructions.
  for (const shared of [
    "Never invent or guess anything about a parcel, a booking, or a ticket",
    "Never say an action was done unless a tool result confirmed it",
    "do not reveal them",
  ]) {
    assert.ok(CARE_INSTRUCTIONS.includes(shared), `care instructions lack: ${shared}`);
    assert.ok(BASE_INSTRUCTIONS.includes(shared), `base instructions lack: ${shared}`);
  }
  assert.match(CARE_INSTRUCTIONS, /care desk/i);
  assert.match(CARE_INSTRUCTIONS, /one question at a time/);
  assert.match(CARE_INSTRUCTIONS, /take ownership/);
  // The care desk can look up the parcel, but has no booking tools.
  assert.match(CARE_INSTRUCTIONS, /get_parcel_status/);
  assert.match(CARE_INSTRUCTIONS, /cannot book or change delivery windows/);
  // The booking rules belong to the main assistant only.
  assert.doesNotMatch(CARE_INSTRUCTIONS, /Booking rules/);
  // The promise rule lives in the care variant of the honesty text.
  assert.ok(
    HONESTY_RULES_CARE.includes(
      "Promise a follow-up only when create_escalation_ticket returned a ticket number in this conversation",
    ),
  );
  // The main assistant's honesty rules do not promise a follow-up at all:
  // they hand the caller to the care desk instead. (This is asserted in the
  // main-graph tests below.)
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

// ---- the main graph hands over (spec 27, part 2) ----

const CARE_ID = CARE_ASSISTANT_ID_PLACEHOLDER;

type AssistantTargetEdge = FlowEdge & { target: Extract<FlowEdge["target"], { type: "assistant" }> };

function isAssistantEdge(e: FlowEdge): e is AssistantTargetEdge {
  return e.target.type === "assistant" && e.target.assistant_id === CARE_ID;
}

test("the main flow passes offline validation with the hand-over edges in place", () => {
  const flow = buildConversationFlow("<shared-tool-id>", CARE_ID);
  assert.deepEqual(
    validateConversationFlow(flow),
    [],
    "the main graph with assistant targets must pass the offline checks",
  );
});

test("the escalate node is gone; every edge that led there targets the care assistant", () => {
  const nodes = buildNodes("<shared-tool-id>");
  assert.ok(!nodes.some((n) => n.id === "n_escalate"), "n_escalate is removed");
  assert.ok(!("escalate" in N), "N.escalate is removed");
  const edges = buildEdges(CARE_ID);
  for (const id of [
    "e_intent_care",
    "e_faq_care",
    "e_verify_care",
    "e_verify_other_care",
    "e_service_care",
    "e_reschedule_care",
  ]) {
    const e = edges.find((x) => x.id === id);
    assert.ok(e !== undefined, `edge ${id} exists`);
    assert.ok(isAssistantEdge(e!), `${e!.id} targets the care assistant`);
    assert.equal(e!.condition.type, "llm", `${e!.id} keeps the isHuman LLM condition`);
    assert.equal(e!.target.voice_mode, "distinct");
  }
  // The timeout edges keep their deterministic expressions, now to the care
  // assistant, from every prompt node.
  for (const [id, from] of [
    ["e_intent_care_timeout", N.intent],
    ["e_faq_care_timeout", N.faq],
    ["e_verify_care_timeout", N.verify],
    ["e_verify_other_care_timeout", N.verify_other],
    ["e_service_care_timeout", N.service],
    ["e_reschedule_care_timeout", N.reschedule],
  ] as const) {
    const e = edges.find((x) => x.id === id);
    assert.ok(e !== undefined, `timeout edge ${id} exists`);
    assert.ok(isAssistantEdge(e!), `${id} targets the care assistant`);
    assert.equal(e!.condition.type, "expression");
    if (e!.condition.type !== "expression") continue;
    assert.deepEqual(e!.condition.expression, {
      type: "comparison",
      op: ">=",
      left: { type: "variable", name: "telnyx_conversation_duration_secs" },
      right: { type: "number_literal", value: ESCALATE_AFTER_SECS },
    });
    assert.equal(e!.start_node_id, from);
  }
  // The speak nodes after resched_off and locked hand over on their default
  // edge, still the only outgoing default each.
  for (const [id, from] of [
    ["e_resched_off_care", N.resched_off],
    ["e_locked_care", N.locked],
  ] as const) {
    const e = edges.find((x) => x.id === id);
    assert.ok(e !== undefined, `default edge ${id} exists`);
    assert.ok(isAssistantEdge(e!), `${id} targets the care assistant`);
    assert.equal(e!.condition.type, "default");
    const defaults = edges.filter(
      (x) => x.start_node_id === from && x.condition.type === "default",
    );
    assert.equal(defaults.length, 1, `${from} keeps exactly one default edge`);
  }
  // Every non-goodbye outgoing edge of the prompt nodes is either a care
  // hand-over or routes within the graph; nothing dangles.
  const nodeIds = new Set(nodes.map((n) => n.id));
  for (const e of edges) {
    if (e.target.type === "node") {
      assert.ok(nodeIds.has(e.target.node_id), `edge ${e.id} targets a real node`);
    }
  }
});

test("the main assistant cannot create tickets and says it is passing the caller on", () => {
  const payload = assistantPayload("<tool>", "<mcp>", CARE_ID);
  assert.equal(payload.name, ASSISTANT_NAME);
  assert.deepEqual(payload.mcp_servers, [
    {
      id: "<mcp>",
      allowed_tools: [
        "verify_caller",
        "get_parcel_status",
        "list_delivery_slots",
        "hold_slot",
        "confirm_reschedule",
      ],
    },
  ]);
  assert.ok(!payload.mcp_servers[0].allowed_tools.includes("create_escalation_ticket"));
  assert.match(BASE_INSTRUCTIONS, /You cannot create tickets/);
  assert.match(BASE_INSTRUCTIONS, /never say a ticket exists/);
  assert.match(BASE_INSTRUCTIONS, /passing them to the care desk/);
  assert.ok(!BASE_INSTRUCTIONS.includes("create_escalation_ticket"));
  assert.ok(
    BASE_INSTRUCTIONS.includes(SPEAKING_RULES) && BASE_INSTRUCTIONS.includes(HONESTY_RULES_MAIN),
    "the main instructions keep the shared rules",
  );
  const nodes = buildNodes("<shared-tool-id>");
  const reschedule = nodes.find((n) => n.id === N.reschedule);
  assert.ok(reschedule !== undefined && reschedule.type === "prompt");
  // The reschedule offer stands for the unavailable case; the one-sentence
  // rule applies once the caller asks (spec 29).
  assert.match(reschedule.instructions, /reply with only the one short sentence/);
  assert.match(reschedule.instructions, /offer to pass the caller to the care desk instead/);
});

// ---- tool scoping and both flows under validate (spec 27, part 3) ----

test("validateToolScoping: the two lists cover all six tools, unknown names rejected", () => {
  // The shipped scoping is valid.
  assert.deepEqual(
    validateToolScoping(MAIN_ALLOWED_TOOLS, CARE_ALLOWED_TOOLS),
    [],
  );
  // An unknown name anywhere is rejected.
  assert.match(
    validateToolScoping([...MAIN_ALLOWED_TOOLS, "book_carriage"], CARE_ALLOWED_TOOLS).join("\n"),
    /unknown tool name "book_carriage"/,
  );
  assert.match(
    validateToolScoping(MAIN_ALLOWED_TOOLS, [...CARE_ALLOWED_TOOLS, "create_escalation_ticket"]).join("\n"),
    /is listed twice/,
  );
  // A tool covered by neither list is reported.
  const missing = validateToolScoping(
    MAIN_ALLOWED_TOOLS.filter((t) => t !== "verify_caller"),
    CARE_ALLOWED_TOOLS.filter((t) => t !== "verify_caller"),
  );
  assert.match(missing.join("\n"), /no assistant is allowed to call "verify_caller"/);
  // Empty lists are rejected too.
  assert.match(
    validateToolScoping([], CARE_ALLOWED_TOOLS).join("\n"),
    /main assistant allowed_tools: must not be empty/,
  );
  assert.match(
    validateToolScoping(MAIN_ALLOWED_TOOLS, []).join("\n"),
    /care assistant allowed_tools: must not be empty/,
  );
});

// ---- chat-test helpers (spec 27, part 4) ----

import { assertOneTicketOnCare, endedOnCare, extractConversation } from "../chat-test.ts";
import type { ScenarioOutcome } from "../chat-test.ts";

const outcome = (ok: boolean, detail: string | null): ScenarioOutcome => ({ ok, detail });

type Message = Record<string, unknown>;

test("endedOnCare: only a conversation that ended on the care assistant passes", () => {
  assert.deepEqual(endedOnCare(extractConversation([], [], ["care"])), outcome(true, null));
  assert.deepEqual(
    endedOnCare(extractConversation([], [], ["main", "care"])),
    outcome(true, null),
  );
  const notOnCare = endedOnCare(extractConversation([], [], ["main", "main"]));
  assert.equal(notOnCare.ok, false);
  assert.match(notOnCare.detail ?? "", /expected the care assistant/);
  assert.equal(endedOnCare(extractConversation([], [], []))!.ok, false);
});

test("assertOneTicketOnCare: one ok ticket on care passes; two ids, failures or no care fail", () => {
  const ticket = (id: string): string => JSON.stringify({ ok: true, ticket_id: id, say: `Ticket ${id}.` });
  const withTicket = (ids: string[], ok = true): Message[] => {
    const msgs: Message[] = [];
    for (const id of ids) {
      msgs.push({ role: "user", text: "please raise a ticket" });
      msgs.push({ role: "assistant", text: "", tool_calls: [{ id: `c-${id}`, type: "function", function: { name: "create_escalation_ticket", arguments: "{}" } }] });
      msgs.push({ role: "tool", text: JSON.stringify({ ok, ticket_id: id, say: "x" }), tool_call_id: `c-${id}` });
    }
    return msgs;
  };
  const good = extractConversation(withTicket(["TK-1"]), [], ["main", "care"]);
  assert.deepEqual(assertOneTicketOnCare(good), outcome(true, null));

  const twoIds = assertOneTicketOnCare(extractConversation(withTicket(["TK-1", "TK-2"]), [], ["main", "care"]));
  assert.equal(twoIds.ok, false);
  assert.match(twoIds.detail ?? "", /exactly one ticket/);

  const failedCall = extractConversation(withTicket(["TK-1"], false), [], ["main", "care"]);
  assert.match(assertOneTicketOnCare(failedCall).detail ?? "", /failed/);

  const neverOnCare = assertOneTicketOnCare(extractConversation(withTicket(["TK-1"]), [], ["main", "main"]));
  assert.equal(neverOnCare.ok, false);
  assert.match(neverOnCare.detail ?? "", /expected the care assistant/);
});
