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
