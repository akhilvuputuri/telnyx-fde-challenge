// Spec 37 tests (assistant side): mid-reschedule the caller can switch to a
// different parcel, so n_reschedule gets the LLM edge to n_verify_other that
// n_faq and n_service already had — the live call stayed in n_reschedule and
// the assistant verified MP1003 with the first parcel's postcode. Because MCP
// tools are callable in every step, the rule that a parcel is verified with
// its own postcode lives in the base instructions, not in a step.

import test from "node:test";
import assert from "node:assert/strict";

import {
  BASE_INSTRUCTIONS,
  CARE_ASSISTANT_ID_PLACEHOLDER,
  CARE_INSTRUCTIONS,
} from "../config.ts";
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

test("BASE_INSTRUCTIONS carries the per-parcel postcode rule", () => {
  assert.match(BASE_INSTRUCTIONS, /Every parcel is verified separately\./);
  assert.match(
    BASE_INSTRUCTIONS,
    /the caller must have told you the postcode for that tracking number in this call\./,
  );
  assert.match(
    BASE_INSTRUCTIONS,
    /Never reuse a postcode the caller gave for a different parcel, and never guess one: ask for it\./,
  );
  // Spec 33's lesson: a rule in the shared instructions names no routing
  // option or transition tool beyond the tools the rule itself is about.
  assert.doesNotMatch(BASE_INSTRUCTIONS, /verify_other|n_reschedule|transition/i);
});

test("the care assistant's instructions do not carry the postcode rule", () => {
  assert.doesNotMatch(CARE_INSTRUCTIONS, /Every parcel is verified separately/);
});

test("the reschedule step asks for the new parcel's tracking number and postcode", () => {
  const reschedule = flow.nodes.find((n) => n.id === N.reschedule);
  assert.ok(reschedule !== undefined && reschedule.type === "prompt", "n_reschedule is a prompt node");
  assert.match(
    reschedule.instructions,
    /If the caller asks about a different parcel, say you will need that parcel's tracking number and postcode\./,
  );
});
