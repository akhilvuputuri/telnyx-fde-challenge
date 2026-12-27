// Spec 29 tests (part 1): the hand-over wording. The live run after spec 27
// failed scenario 10 because the main assistant announced the hand-over and
// then asked its own question — on chat the LLM edge is judged after the
// reply, so the question kept the conversation on the main assistant and the
// caller had to ask twice. The promise rule now allows exactly one short
// sentence (no question, no offer, in every step), the reschedule node must
// not contradict it, and the isHuman condition judges the caller's own most
// recent message whatever the assistant replied.

import test from "node:test";
import assert from "node:assert/strict";

import { BASE_INSTRUCTIONS, CARE_ASSISTANT_ID_PLACEHOLDER, MAIN_PROMISE_RULE } from "../config.ts";
import { buildEdges, buildNodes, N } from "../workflow.ts";

test("the promise rule is one short sentence, no question, no offer, in every step", () => {
  assert.ok(
    BASE_INSTRUCTIONS.includes(MAIN_PROMISE_RULE),
    "the main instructions carry the promise rule",
  );
  assert.match(MAIN_PROMISE_RULE, /In every step/);
  assert.match(MAIN_PROMISE_RULE, /when the caller asks for a ticket, a complaint, a human, or a callback/);
  assert.match(MAIN_PROMISE_RULE, /one short sentence/);
  assert.match(MAIN_PROMISE_RULE, /passing them to the care desk/);
  assert.match(MAIN_PROMISE_RULE, /nothing else: no question, no offer, no other option/);
});

test("every isHuman edge judges the caller's message, not the assistant's reply", () => {
  const isHumanEdges = buildEdges(CARE_ASSISTANT_ID_PLACEHOLDER).filter(
    (e) => e.condition.type === "llm" && e.condition.prompt.includes("most recent message asks for a ticket"),
  );
  assert.ok(isHumanEdges.length >= 6, "every prompt node routes its human edge with isHuman");
  const prompts = isHumanEdges.map((e) => (e.condition.type === "llm" ? e.condition.prompt : ""));
  assert.equal(new Set(prompts).size, 1, "all hand-over edges share one condition");
  for (const p of prompts) {
    assert.match(p, /The caller's own most recent message asks for/);
    assert.match(p, /whatever the assistant said or asked in its own latest reply/);
    assert.match(p, /a question from the assistant does not stop this transition/);
    assert.match(p, /Asking for a ticket instead of continuing a booking counts/);
    // The judged subjects are unchanged from spec 21.
    assert.match(p, /person/i);
    assert.match(p, /complaint/i);
    assert.match(p, /callback/i);
  }
});

test("the reschedule node does not promise, ask, or offer around the hand-over", () => {
  const nodes = new Map(buildNodes("tool-<shared>").map((n) => [n.id, n]));
  const reschedule = nodes.get(N.reschedule)!;
  const text = reschedule.type === "prompt" ? reschedule.instructions : "";
  // No contradiction: no offer, no question on the hand-over path.
  assert.doesNotMatch(text, /offer to (?:pass|raise)/i);
  assert.match(text, /reply with only the one short sentence/);
  // And the booking flow itself is unchanged.
  assert.match(text, /Ask which window the caller wants/);
});

test("the promise rule restricts the reply, not the routing", () => {
  // On calls every LLM edge is offered to the model as a transition tool, so
  // instructions that forbid tool calls silently stop routing (see
  // assistant/README.md). The rule limits what the assistant may *say*.
  assert.doesNotMatch(MAIN_PROMISE_RULE, /never call|do not call|without calling/i);
  assert.doesNotMatch(MAIN_PROMISE_RULE, /do not use tools|no tools/i);
});
