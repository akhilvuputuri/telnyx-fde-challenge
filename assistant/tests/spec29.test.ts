// Spec 29 tests (part 1): the hand-over wording. The live run after spec 27
// failed scenario 10 because the main assistant announced the hand-over and
// then asked its own question — on chat the LLM edge is judged after the
// reply, so the question kept the conversation on the main assistant and the
// caller had to ask twice. The promise rule now allows exactly one short
// sentence (no question, no offer, in every step): the reschedule node keeps
// its offer for the case where a tool says rescheduling is unavailable — a
// caller who has not asked for anything — and hands over in one sentence only
// once the caller asks. The isHuman condition judges the caller's own most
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
  assert.match(MAIN_PROMISE_RULE, /no question, no offer/);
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

test("the reschedule node offers the care desk when a tool says unavailable, then hands over once asked", () => {
  const nodes = new Map(buildNodes("tool-<shared>").map((n) => [n.id, n]));
  const reschedule = nodes.get(N.reschedule)!;
  const text = reschedule.type === "prompt" ? reschedule.instructions : "";
  // The offer stays (review of spec 29): a caller whose reschedule failed is
  // offered the care desk — that caller has not asked for anything yet, so
  // removing the offer left them at a dead end. Once the caller asks for a
  // ticket, a complaint, a human or a callback, the one-sentence rule takes
  // over: no question, no offer.
  assert.match(text, /say so and offer to pass the caller to the care desk instead/);
  assert.match(text, /If the caller then asks for a ticket, a complaint, a human or a callback, reply with only the one short sentence/);
  // And the booking flow itself is unchanged.
  assert.match(text, /Ask which window the caller wants/);
});

test("the promise rule calls for the transition tool, never against tools in general", () => {
  // On calls every LLM edge is offered to the model as a transition tool, so
  // instructions that forbid tool calls silently stop routing (see
  // assistant/README.md). Wording B (spec 33 correction) asks the model to
  // call the transition tool when one exists, lets the sentence stand alone
  // when it does not, and forbids only faking the hand-over with a parcel or
  // booking tool — the exact failure the live chat round measured.
  assert.match(MAIN_PROMISE_RULE, /in that same reply call the transition tool for the care desk when you have one/);
  assert.match(MAIN_PROMISE_RULE, /never use a parcel or booking tool to reach the care desk/);
  assert.doesNotMatch(MAIN_PROMISE_RULE, /never call|do not call|do not use tools|no tools/i);
});

// ---- the new chat-test checks (part 2) ----

import {
  assistantRepliesOnTurn,
  endedOnCare,
  extractConversation,
  noQuestionOnTurn,
  onCareAfterTurn,
  scenarios,
} from "../chat-test.ts";
import type { ScenarioOutcome } from "../chat-test.ts";

type Message = Record<string, unknown>;

// The transcript of scenario 10 as it went live, and as it should go: the
// asking turn is the third (0-based 2). `mainReplyOnAsk` is the main
// assistant's reply on that turn; `assistants` is what the platform recorded
// after each turn.
function scenario10Transcript(mainReplyOnAsk: string): Message[] {
  const s = scenarios.find((x) => x.id === 10 && x.run === 1)!;
  const msgs: Message[] = [];
  s.turns.forEach((turn, i) => {
    msgs.push({ role: "user", text: turn });
    if (i === 2) {
      msgs.push({ role: "assistant", text: mainReplyOnAsk });
    } else if (i === 3) {
      msgs.push({
        role: "assistant",
        text: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "create_escalation_ticket", arguments: "{}" } }],
      });
      msgs.push({
        role: "tool",
        text: JSON.stringify({ ok: true, ticket_id: "TK-1", say: "Ticket TK-1." }),
        tool_call_id: "c1",
      });
      msgs.push({ role: "assistant", text: "Ticket T K one. Anything else?" });
    } else {
      msgs.push({ role: "assistant", text: "Of course. Let me check the delivery windows for you." });
    }
  });
  return msgs;
}

const good = extractConversation(
  scenario10Transcript("I am passing you to the care desk now."),
  scenarios.find((x) => x.id === 10 && x.run === 1)!.turns,
  ["main", "main", "care", "care"],
);

test("the hand-over checks pass on the fixed transcript", () => {
  assert.deepEqual(onCareAfterTurn(good, 2), { ok: true, detail: null } satisfies ScenarioOutcome);
  assert.deepEqual(noQuestionOnTurn(good, 2), { ok: true, detail: null } satisfies ScenarioOutcome);
  assert.deepEqual(assistantRepliesOnTurn(good, 2), ["I am passing you to the care desk now."]);
  assert.deepEqual(scenarios.find((x) => x.id === 10 && x.run === 1)!.assert(good), {
    ok: true,
    detail: null,
  });
});

test("the checks fail exactly as the live run did", () => {
  // The live failure: the reply announced the pass and then asked its own
  // question, which kept the conversation on the main assistant for one more
  // turn (main, main, main, care).
  const relapse = extractConversation(
    scenario10Transcript(
      "I'll pass you to the care desk. Would you still like to choose one of the delivery windows?",
    ),
    scenarios.find((x) => x.id === 10 && x.run === 1)!.turns,
    ["main", "main", "main", "care"],
  );
  const late = onCareAfterTurn(relapse, 2);
  assert.equal(late.ok, false);
  assert.match(late.detail ?? "", /after turn 3 the conversation was still on main/);

  const question = noQuestionOnTurn(relapse, 2);
  assert.equal(question.ok, false);
  assert.match(question.detail ?? "", /asked a question instead of handing over/);
  assert.match(question.detail ?? "", /delivery windows/);

  const outcome = scenarios.find((x) => x.id === 10 && x.run === 1)!.assert(relapse);
  assert.equal(outcome.ok, false);

  // The no-question check fires on the reply text alone, too.
  const askedButCare = extractConversation(
    scenario10Transcript("I'll pass you to the care desk. Would you still like a window?"),
    scenarios.find((x) => x.id === 10 && x.run === 1)!.turns,
    ["main", "main", "care", "care"],
  );
  assert.equal(noQuestionOnTurn(askedButCare, 2).ok, false);
  assert.equal(onCareAfterTurn(askedButCare, 2).ok, true);
});

test("onCareAfterTurn reports the turn that lagged, not just the end state", () => {
  const lagged = extractConversation([], ["a", "b", "c"], ["main", "main", "main"]);
  assert.equal(onCareAfterTurn(lagged, 2).ok, false);
  assert.equal(endedOnCare(lagged).ok, false);
});
