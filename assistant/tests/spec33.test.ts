// Spec 33 tests: the hand-over wording. Two live voice calls (27 December
// 2026) failed after spec 29: call D said "I'm passing you to the care desk
// now" and stayed on the main assistant, because on calls an LLM edge is a
// tool the model must select in the same turn as its reply and the rule only
// said what to announce. The rule now names the routing option; chat judges
// edges separately after the reply, so only wording tests can hold this.

import test from "node:test";
import assert from "node:assert/strict";

import { BASE_INSTRUCTIONS, MAIN_PROMISE_RULE } from "../config.ts";
import { N, buildNodes } from "../workflow.ts";

function rescheduleInstructions(): string {
  const node = buildNodes("<shared-tool-id>").find((n) => n.id === N.reschedule);
  assert.ok(node !== undefined && node.type === "prompt", "n_reschedule is a prompt node");
  return node.instructions;
}

test("the main rule names the routing option and no longer says by itself or nothing else", () => {
  assert.ok(
    BASE_INSTRUCTIONS.includes(MAIN_PROMISE_RULE),
    "the main instructions carry the promise rule",
  );
  // The hand-over is announced in one short sentence, still with no question,
  // no offer and no other option (spec 29 kept).
  assert.match(MAIN_PROMISE_RULE, /In every step/);
  assert.match(MAIN_PROMISE_RULE, /when the caller asks for a ticket, a complaint, a human, or a callback/);
  assert.match(MAIN_PROMISE_RULE, /one short sentence that says you are passing them to the care desk/);
  assert.match(MAIN_PROMISE_RULE, /with no question, no offer and no other option/);
  // Spec 33: the same reply must select the routing option, and saying it
  // without selecting it is called out as stranding the caller.
  assert.match(MAIN_PROMISE_RULE, /in that same reply select the routing option that hands the caller to the care desk/);
  assert.match(MAIN_PROMISE_RULE, /Saying it without selecting it leaves the caller stranded/);
  // The old wording suggested the platform hands over by itself; both phrases
  // are gone.
  assert.doesNotMatch(MAIN_PROMISE_RULE, /by itself|nothing else/i);
});

test("n_reschedule agrees with the main rule", () => {
  const text = rescheduleInstructions();
  assert.match(text, /If the caller then asks for a ticket, a complaint, a human or a callback, reply with only the one short sentence/);
  assert.match(text, /with no question, no offer and no other option, and in that same reply select the routing option that hands the caller to the care desk/);
  assert.doesNotMatch(text, /by itself|nothing else/i);
  // The offer for the caller who has not asked for anything stays (spec 29).
  assert.match(text, /say so and offer to pass the caller to the care desk instead/);
  // The booking flow is unchanged.
  assert.match(text, /Ask which window the caller wants/);
});

test("the rule still restricts what the assistant says, never the tools", () => {
  // On calls every LLM edge is offered to the model as a transition tool, so
  // instructions that forbid tool calls silently stop routing (see
  // assistant/README.md). Naming the routing option is an instruction to use
  // it, not a ban.
  assert.doesNotMatch(MAIN_PROMISE_RULE, /never call|do not call|without calling/i);
  assert.doesNotMatch(MAIN_PROMISE_RULE, /do not use tools|no tools/i);
});
