// Spec 38 tests (assistant side): every talking step can end the call. The
// two verification steps had no edge to n_goodbye — their only exits were
// verified, locked, the care desk and the 600-second timeout — so a caller
// who failed verification and said goodbye heard a farewell but the call
// could not reach n_goodbye and n_hangup. Found by reading buildEdges(),
// not by a failing call.

import test from "node:test";
import assert from "node:assert/strict";

import { CARE_ASSISTANT_ID_PLACEHOLDER } from "../config.ts";
import { buildConversationFlow, N, type ConversationFlow } from "../workflow.ts";
import { validateConversationFlow, validateEdgeOrder, validatePromptExits } from "../validate.ts";

const flow = buildConversationFlow("<shared-tool-id>", CARE_ASSISTANT_ID_PLACEHOLDER);
const edgesById = new Map(flow.edges.map((e) => [e.id, e]));

test("e_verify_goodbye and e_verify_other_goodbye exist, are LLM edges with IS_DONE_PROMPT", () => {
  const shared = edgesById.get("e_intent_goodbye");
  assert.ok(shared !== undefined && shared.condition.type === "llm", "the shared done prompt exists");
  for (const [id, from] of [
    ["e_verify_goodbye", N.verify],
    ["e_verify_other_goodbye", N.verify_other],
  ] as const) {
    const e = edgesById.get(id);
    assert.ok(e !== undefined, `${id} exists`);
    assert.equal(e!.start_node_id, from, `${id} leaves ${from}`);
    assert.ok(
      e!.target.type === "node" && e!.target.node_id === N.goodbye,
      `${id} targets n_goodbye`,
    );
    assert.equal(e!.condition.type, "llm", `${id} is an LLM edge`);
    if (e!.condition.type === "llm") {
      assert.equal(e!.condition.prompt, shared!.condition.prompt, `${id} uses IS_DONE_PROMPT`);
    }
  }
});

test("each new goodbye edge is declared last among its step's LLM edges", () => {
  for (const [from, id] of [
    [N.verify, "e_verify_goodbye"],
    [N.verify_other, "e_verify_other_goodbye"],
  ] as const) {
    const llmOrder = flow.edges
      .filter((e) => e.start_node_id === from && e.condition.type === "llm")
      .map((e) => e.id);
    assert.equal(llmOrder[llmOrder.length - 1], id, `${id} is the last LLM edge of ${from}`);
  }
});

test("the main graph is 11 nodes / 39 edges and validates clean", () => {
  assert.equal(flow.nodes.length, 11, "11 nodes");
  assert.equal(flow.edges.length, 39, "39 edges");
  assert.deepEqual(validateConversationFlow(flow), []);
  assert.deepEqual(validateEdgeOrder(flow), []);
  assert.deepEqual(validatePromptExits(flow), []);
});

// ---- the exits rule: removing a required exit must name the node ----

test("removing the care edge fails validatePromptExits with the node named", () => {
  const copy: ConversationFlow = {
    ...flow,
    edges: flow.edges.filter((e) => e.id !== "e_service_care"),
  };
  const errors = validatePromptExits(copy);
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(errors[0]!, /prompt node n_service/);
  assert.match(errors[0]!, /no LLM edge to the care assistant/);
});

test("removing the goodbye edge fails validatePromptExits with the node named", () => {
  const copy: ConversationFlow = {
    ...flow,
    edges: flow.edges.filter((e) => e.id !== "e_service_goodbye"),
  };
  const errors = validatePromptExits(copy);
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(errors[0]!, /prompt node n_service/);
  assert.match(errors[0]!, /no LLM edge to n_goodbye/);
});

test("removing the route to verification fails validatePromptExits with the node named", () => {
  const copy: ConversationFlow = {
    ...flow,
    edges: flow.edges.filter((e) => e.id !== "e_service_verify_other"),
  };
  const errors = validatePromptExits(copy);
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(errors[0]!, /prompt node n_service/);
  assert.match(errors[0]!, /no edge to n_verify or n_verify_other/);
});
