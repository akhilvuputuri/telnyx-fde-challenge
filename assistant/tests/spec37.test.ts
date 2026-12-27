// Spec 37 tests (assistant side): mid-reschedule the caller can switch to a
// different parcel, so n_reschedule gets the LLM edge to n_verify_other that
// n_faq and n_service already had — the live call stayed in n_reschedule and
// the assistant verified MP1003 with the first parcel's postcode. The
// instruction-side tests live below, with the rule that keeps every parcel on
// its own postcode.

import test from "node:test";
import assert from "node:assert/strict";

import { CARE_ASSISTANT_ID_PLACEHOLDER } from "../config.ts";
import { buildConversationFlow, N } from "../workflow.ts";
import { validateConversationFlow, validateEdgeOrder } from "../validate.ts";

const flow = buildConversationFlow("<shared-tool-id>", CARE_ASSISTANT_ID_PLACEHOLDER);
const edgesById = new Map(flow.edges.map((e) => [e.id, e]));

test("e_reschedule_verify_other exists, leaves reschedule for verify_other, and is an LLM edge", () => {
  const e = edgesById.get("e_reschedule_verify_other");
  assert.ok(e !== undefined, "the edge exists");
  assert.equal(e!.start_node_id, N.reschedule, "it leaves n_reschedule");
  assert.ok(
    e!.target.type === "node" && e!.target.node_id === N.verify_other,
    "it targets n_verify_other",
  );
  assert.equal(e!.condition.type, "llm", "it is an LLM edge");
  if (e!.condition.type === "llm") {
    assert.match(
      e!.condition.prompt,
      /a different parcel \(another tracking number\)/,
      "the condition names a different parcel",
    );
  }
});

test("the edge is declared after e_reschedule_care and before e_reschedule_service", () => {
  const order = flow.edges
    .filter((e) => e.start_node_id === N.reschedule)
    .map((e) => e.id);
  const care = order.indexOf("e_reschedule_care");
  const verifyOther = order.indexOf("e_reschedule_verify_other");
  const service = order.indexOf("e_reschedule_service");
  assert.ok(care >= 0, "the reschedule care edge exists");
  assert.ok(verifyOther > care, "the care edge comes first");
  assert.ok(service > verifyOther, "the verify_other edge comes before the service edge");
});

test("n_faq, n_service and n_reschedule each have an LLM edge to n_verify_other", () => {
  for (const from of [N.faq, N.service, N.reschedule]) {
    const e = flow.edges.find(
      (x) =>
        x.start_node_id === from &&
        x.condition.type === "llm" &&
        x.target.type === "node" &&
        x.target.node_id === N.verify_other,
    );
    assert.ok(e !== undefined, `${from} has an LLM edge to n_verify_other`);
  }
});

test("the main graph is 11 nodes / 37 edges and validates clean", () => {
  assert.equal(flow.nodes.length, 11, "11 nodes");
  assert.equal(flow.edges.length, 37, "37 edges");
  assert.deepEqual(validateConversationFlow(flow), []);
  assert.deepEqual(validateEdgeOrder(flow), []);
});
