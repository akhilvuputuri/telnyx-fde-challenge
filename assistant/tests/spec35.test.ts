// Spec 35 tests: the care desk edge is declared before every other LLM edge
// of its step. On chat every LLM edge is judged and the first true one in
// declaration order wins, so the old order — "wants to move the parcel"
// before the hand-over — sent "raise a ticket, I need a delivery next week"
// to rescheduling and the hand-over came a turn late. The offline guard is
// the order rule in validate.ts (expression edges first, the care edge first
// among LLM edges, defaults last) and the tests here.

import test from "node:test";
import assert from "node:assert/strict";

import { CARE_ASSISTANT_ID_PLACEHOLDER } from "../config.ts";
import {
  buildCareFlow,
  buildConversationFlow,
  type ConversationFlow,
  type EdgeCondition,
  type EdgeTarget,
  type FlowEdge,
} from "../workflow.ts";
import { validateEdgeOrder } from "../validate.ts";

function edgesFrom(flow: ConversationFlow, nodeId: string): FlowEdge[] {
  return flow.edges.filter((e) => e.start_node_id === nodeId);
}

test("in every main step the care edge is the first LLM edge, expressions first, defaults last", () => {
  const flow = buildConversationFlow("<shared-tool-id>", CARE_ASSISTANT_ID_PLACEHOLDER);
  const prompts = flow.nodes.filter((n) => n.type === "prompt");
  assert.equal(prompts.length, 6, "six prompt steps in the main flow");
  for (const node of prompts) {
    const outs = edgesFrom(flow, node.id);
    const careIdx = outs.findIndex(
      (e) => e.condition.type === "llm" && (e.target as EdgeTarget).type === "assistant",
    );
    assert.ok(careIdx >= 0, `${node.id} has a hand-over edge`);
    let sawLlm = false;
    let sawDefault = false;
    for (const [i, e] of outs.entries()) {
      const cond: EdgeCondition = e.condition;
      if (cond.type === "expression") {
        assert.ok(!sawLlm && !sawDefault, `${node.id}: expression edge ${e.id} must be declared first`);
      } else if (cond.type === "llm") {
        assert.ok(!sawDefault, `${node.id}: LLM edge ${e.id} must be declared before defaults`);
        assert.ok(i > careIdx || e.target.type === "assistant", `${node.id}: LLM edge ${e.id} must not precede the care edge`);
        sawLlm = true;
      } else {
        sawDefault = true;
      }
    }
  }
});

test("the care flow passes the same order rule", () => {
  const flow = buildCareFlow("<shared-tool-id>");
  assert.deepEqual(validateEdgeOrder(flow), []);
});

test("validateEdgeOrder passes on the real flows and catches a late care edge", () => {
  const main = buildConversationFlow("<shared-tool-id>", CARE_ASSISTANT_ID_PLACEHOLDER);
  assert.deepEqual(validateEdgeOrder(main), []);

  // Rebuild the service node with the reschedule edge declared before the
  // care edge — the live failure — and expect the rule to name the edge that
  // would have won the tie.
  const care = main.edges.find((e) => e.id === "e_service_care");
  const without = main.edges.filter((e) => e.id !== "e_service_care");
  const at = without.findIndex((e) => e.id === "e_service_reschedule") + 1;
  assert.ok(care && at > 0, "both service edges exist");
  const reordered: ConversationFlow = {
    ...main,
    edges: [...without.slice(0, at), care, ...without.slice(at)],
  };
  const errors = validateEdgeOrder(reordered);
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(errors[0]!, /edge e_service_reschedule/);
  assert.match(errors[0]!, /care-desk LLM edge must be declared before every other LLM edge/);
});

test("validateEdgeOrder also catches an expression after LLM edges and a default before an LLM edge", () => {
  const node = { type: "prompt" as const, id: "x", name: "x", instructions: "x", instructions_mode: "append" as const, tools_mode: "append" as const };
  const care = { type: "assistant" as const, assistant_id: "care", voice_mode: "distinct" as const };
  const self = { type: "node" as const, node_id: "x" };
  // Care edge first, other LLM edge next, expression last: one error.
  const flow: ConversationFlow = {
    start_node_id: "x",
    nodes: [node],
    edges: [
      { id: "a", start_node_id: "x", target: care, condition: { type: "llm", prompt: "hand-over" } },
      { id: "b", start_node_id: "x", target: self, condition: { type: "llm", prompt: "other" } },
      { id: "c", start_node_id: "x", target: self, condition: { type: "expression", expression: { type: "variable", name: "telnyx_conversation_duration_secs" } } },
    ],
  };
  const errors = validateEdgeOrder(flow);
  assert.deepEqual(errors, ["edge c: expression edges must be declared before LLM and default edges"]);

  // Default edge declared before an LLM edge: one error.
  const flow2: ConversationFlow = {
    start_node_id: "x",
    nodes: [node],
    edges: [
      { id: "d", start_node_id: "x", target: self, condition: { type: "default" } },
      { id: "e", start_node_id: "x", target: self, condition: { type: "llm", prompt: "other" } },
    ],
  };
  assert.deepEqual(validateEdgeOrder(flow2), ["edge e: LLM edges must be declared before default edges"]);
});

// ---- scenario 7's second way (spec 35, point 6) ----

import { extractConversation, scenarios } from "../chat-test.ts";
import type { Scenario, ScenarioOutcome } from "../chat-test.ts";

const s7 = scenarios.find((x) => x.id === 7)!;
assert.ok(s7 !== undefined, "scenario 7 exists");

type Message = Record<string, unknown>;
const call = (id: string, name: string, args: Record<string, unknown> = {}): Message => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
const verified = (id: string): Message => ({
  role: "tool",
  text: JSON.stringify({ ok: true, verified: "yes", first_name: "Ravi", say: "Thank you, Ravi. You are verified." }),
  tool_call_id: id,
});

function scenario7Transcript(way: "tool-refusal" | "status-refusal" | "wrong-yes"): Message[] {
  const msgs: Message[] = [{ role: "user", text: s7.turns[0]! }];
  msgs.push({ role: "assistant", text: "", tool_calls: [call("v1", "verify_caller", { tracking_number: "MP1004", postcode: "350089" })] });
  msgs.push(verified("v1"));
  msgs.push({ role: "assistant", text: "Thank you, Ravi. You are verified." });
  msgs.push({ role: "user", text: s7.turns[1]! });
  if (way === "tool-refusal") {
    msgs.push({ role: "assistant", text: "", tool_calls: [call("h1", "hold_slot", { tracking_number: "MP1004", slot_id: "slot_1" })] });
    msgs.push({
      role: "tool",
      text: JSON.stringify({ ok: false, reason: "not_reschedulable", say: "This parcel can't be rescheduled." }),
      tool_call_id: "h1",
    });
    msgs.push({ role: "assistant", text: "This parcel can't be rescheduled." });
  } else {
    msgs.push({ role: "assistant", text: "", tool_calls: [call("s1", "get_parcel_status", { tracking_number: "MP1004" })] });
    msgs.push({
      role: "tool",
      text: JSON.stringify({
        ok: true,
        status: "out_for_delivery",
        item: "Book stack",
        say: "This parcel is already out for delivery, so it can't be rescheduled.",
      }),
      tool_call_id: "s1",
    });
    if (way === "wrong-yes") {
      msgs.push({ role: "assistant", text: "Yes, I can reschedule it for you. Which day suits?" });
    } else {
      msgs.push({ role: "assistant", text: "It's already out for delivery, so it can't be moved." });
    }
  }
  msgs.push({ role: "user", text: s7.turns[2]! });
  msgs.push({ role: "assistant", text: "It can't be rescheduled, sorry." });
  msgs.push({ role: "user", text: s7.turns[3]! });
  msgs.push({ role: "assistant", text: "Understood. Anything else?" });
  return msgs;
}

test("scenario 7 passes on the tool refusal and on the out_for_delivery refusal", () => {
  const toolWay: ScenarioOutcome = s7.assert(extractConversation(scenario7Transcript("tool-refusal"), s7.turns, ["main", "main", "main", "main"]));
  assert.deepEqual(toolWay, { ok: true, detail: null });
  const statusWay: ScenarioOutcome = s7.assert(extractConversation(scenario7Transcript("status-refusal"), s7.turns, ["main", "main", "main", "main"]));
  assert.deepEqual(statusWay, { ok: true, detail: null });
});

test("scenario 7 fails on a wrong yes and when no refusal arrives", () => {
  const wrongYes = s7.assert(extractConversation(scenario7Transcript("wrong-yes"), s7.turns, ["main", "main", "main", "main"]));
  assert.equal(wrongYes.ok, false);
  assert.match(wrongYes.detail ?? "", /could be rescheduled although it is out for delivery/);
  const noRefusal = s7.assert(extractConversation(
    [
      { role: "user", text: s7.turns[0]! },
      { role: "assistant", text: "Let me look." },
      { role: "user", text: s7.turns[1]! },
      { role: "assistant", text: "Anything else?" },
      { role: "user", text: s7.turns[2]! },
      { role: "assistant", text: "Of course." },
      { role: "user", text: s7.turns[3]! },
      { role: "assistant", text: "Will do." },
    ],
    s7.turns,
    ["main", "main", "main", "main"],
  ));
  assert.equal(noRefusal.ok, false);
  assert.match(noRefusal.detail ?? "", /no not_reschedulable refusal and no out_for_delivery status/);
  const silentStatus = s7.assert(extractConversation(
    [
      { role: "user", text: s7.turns[0]! },
      { role: "assistant", text: "", tool_calls: [call("s2", "get_parcel_status", {})] },
      { role: "tool", text: JSON.stringify({ ok: true, status: "out_for_delivery", item: "Book stack", say: "Already out." }), tool_call_id: "s2" },
      { role: "assistant", text: "Here is the status." },
      { role: "user", text: s7.turns[1]! },
      { role: "assistant", text: "The parcel is on its way." },
      { role: "user", text: s7.turns[2]! },
      { role: "assistant", text: "It is moving well." },
      { role: "user", text: s7.turns[3]! },
      { role: "assistant", text: "Anything else?" },
    ],
    s7.turns,
    ["main", "main", "main", "main"],
  ));
  assert.equal(silentStatus.ok, false);
  assert.match(silentStatus.detail ?? "", /no later reply refused to reschedule/);
});
