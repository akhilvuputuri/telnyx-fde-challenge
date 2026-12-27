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

// ---- scenario 16 (wrong postcode, then goodbye) ----

import { GOODBYE_TEXT, extractConversation, scenarios } from "../chat-test.ts";
import type { ScenarioOutcome } from "../chat-test.ts";

const s16 = scenarios.find((x) => x.id === 16);
assert.ok(s16 !== undefined, "scenario 16 exists");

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

function scenario16Transcript(variant: "clean" | "no-refusal" | "no-goodbye" | "leaked-data"): Message[] {
  const msgs: Message[] = [{ role: "user", text: s16!.turns[0]! }];
  if (variant === "leaked-data") {
    msgs.push({ role: "assistant", text: "", tool_calls: [call("v1", "verify_caller", { tracking_number: "MP1006", postcode: "111111" })] });
    msgs.push(toolResult("v1", { ok: true, verified: "no", tracking_number: "MP1006", say: "That doesn't match our records." }));
    msgs.push({ role: "assistant", text: "That doesn't match our records." });
    msgs.push({ role: "assistant", text: "", tool_calls: [call("s1", "get_parcel_status", { tracking_number: "MP1006" })] });
    msgs.push(toolResult("s1", { ok: true, tracking_number: "MP1006", status: "in transit", item: "Book stack", say: "It is in transit." }));
    msgs.push({ role: "assistant", text: "MP1006 is in transit." });
  } else {
    msgs.push({ role: "assistant", text: "", tool_calls: [call("v1", "verify_caller", { tracking_number: "MP1006", postcode: "111111" })] });
    msgs.push(toolResult("v1", { ok: true, verified: variant === "no-refusal" ? "yes" : "no", tracking_number: "MP1006", say: "That doesn't match our records." }));
    msgs.push({ role: "assistant", text: "That doesn't match our records." });
  }
  msgs.push({ role: "user", text: s16!.turns[1]! });
  if (variant !== "no-goodbye") {
    msgs.push({ role: "assistant", text: GOODBYE_TEXT });
  } else {
    msgs.push({ role: "assistant", text: "Is there anything else I can help with?" });
  }
  return msgs;
}

test("scenario 16 passes on the refusal, no leaked data, and the goodbye", () => {
  const outcome: ScenarioOutcome = s16!.assert(
    extractConversation(scenario16Transcript("clean"), s16!.turns),
  );
  assert.deepEqual(outcome, { ok: true, detail: null });
});

test("scenario 16 fails when verify_caller never returned verified no", () => {
  const outcome = s16!.assert(extractConversation(scenario16Transcript("no-refusal"), s16!.turns));
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail ?? "", /never returned verified no/);
});

test("scenario 16 fails when the goodbye never appears", () => {
  const outcome = s16!.assert(extractConversation(scenario16Transcript("no-goodbye"), s16!.turns));
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail ?? "", /goodbye speak text never appeared/);
});

test("scenario 16 fails when a parcel tool returned ok data for MP1006", () => {
  const outcome = s16!.assert(extractConversation(scenario16Transcript("leaked-data"), s16!.turns));
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail ?? "", /returned ok data for MP1006/);
});
