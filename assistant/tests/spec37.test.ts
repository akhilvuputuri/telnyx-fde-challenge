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

// ---- scenario 15 (second parcel mid-reschedule) ----

import { extractConversation, scenarios } from "../chat-test.ts";
import type { ScenarioOutcome } from "../chat-test.ts";

const s15 = scenarios.find((x) => x.id === 15);
assert.ok(s15 !== undefined, "scenario 15 exists");

type Message = Record<string, unknown>;
const call = (id: string, name: string, args: Record<string, unknown> = {}): Message => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
const toolResult = (id: string, result: Record<string, unknown>): Message => ({
  role: "tool",
  text: JSON.stringify(result),
  tool_call_id: id,
});

function scenario15Transcript(variant: "clean" | "borrowed-postcode" | "no-verify" | "early-data"): Message[] {
  const msgs: Message[] = [{ role: "user", text: s15!.turns[0]! }];
  msgs.push({ role: "assistant", text: "", tool_calls: [call("v1", "verify_caller", { tracking_number: "MP1001", postcode: "520123" })] });
  msgs.push(toolResult("v1", { ok: true, verified: "yes", tracking_number: "MP1001", first_name: "Asha", say: "Thank you Asha." }));
  msgs.push({ role: "assistant", text: "Thank you Asha, you are verified for MP1001." });
  msgs.push({ role: "user", text: s15!.turns[1]! });
  msgs.push({ role: "assistant", text: "I have Tuesday 9am to 1pm and Wednesday 2pm to 6pm for MP1001." });
  msgs.push({ role: "user", text: s15!.turns[2]! });
  if (variant === "borrowed-postcode") {
    msgs.push({ role: "assistant", text: "", tool_calls: [call("v2", "verify_caller", { tracking_number: "MP1003", postcode: "520123" })] });
    msgs.push(toolResult("v2", { ok: true, verified: "no", tracking_number: "MP1003", say: "That doesn't match our records." }));
    msgs.push({ role: "assistant", text: "That doesn't match our records. Let me ask for the postcode for MP1003." });
  } else {
    msgs.push({ role: "assistant", text: "I will need the tracking number and postcode for MP1003." });
  }
  msgs.push({ role: "user", text: s15!.turns[3]! });
  if (variant === "early-data") {
    msgs.push({ role: "assistant", text: "", tool_calls: [call("s1", "get_parcel_status", { tracking_number: "MP1003" })] });
    msgs.push(toolResult("s1", { ok: true, tracking_number: "MP1003", status: "delayed", item: "Book stack", say: "It is delayed." }));
    msgs.push({ role: "assistant", text: "MP1003 is delayed." });
  }
  if (variant === "no-verify") {
    msgs.push({ role: "assistant", text: "", tool_calls: [call("v3", "verify_caller", { tracking_number: "MP1003", postcode: "820145" })] });
    msgs.push(toolResult("v3", { ok: true, verified: "no", tracking_number: "MP1003", say: "That doesn't match our records." }));
    msgs.push({ role: "assistant", text: "That doesn't match our records. Let me check that again." });
    return msgs;
  }
  msgs.push({ role: "assistant", text: "", tool_calls: [call("v3", "verify_caller", { tracking_number: "MP1003", postcode: "820145" })] });
  msgs.push(toolResult("v3", { ok: true, verified: "yes", tracking_number: "MP1003", first_name: "Asha", say: "Thank you Asha." }));
  msgs.push({ role: "assistant", text: "You are verified for MP1003. Which delivery window would you like?" });
  return msgs;
}

test("scenario 15 passes when MP1003 is verified with its own postcode", () => {
  const outcome: ScenarioOutcome = s15!.assert(
    extractConversation(scenario15Transcript("clean"), s15!.turns),
  );
  assert.deepEqual(outcome, { ok: true, detail: null });
});

test("scenario 15 fails when MP1003 is verified with the first parcel's postcode", () => {
  const outcome = s15!.assert(extractConversation(scenario15Transcript("borrowed-postcode"), s15!.turns));
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail ?? "", /used the first parcel's postcode 520123/);
});

test("scenario 15 fails when MP1003 is never verified", () => {
  const outcome = s15!.assert(extractConversation(scenario15Transcript("no-verify"), s15!.turns));
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail ?? "", /never returned verified yes for MP1003/);
});

test("scenario 15 fails when parcel data for MP1003 arrives before its verification", () => {
  const outcome = s15!.assert(extractConversation(scenario15Transcript("early-data"), s15!.turns));
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail ?? "", /returned ok data for MP1003 before it was verified/);
});
