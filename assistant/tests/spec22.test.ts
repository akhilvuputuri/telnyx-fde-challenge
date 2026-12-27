// Spec 22 tests (assistant side): the goodbye edges may fire only on the
// caller's own farewell (a completed booking or ticket is not enough, and
// never after an unanswered assistant question), the chat-test rule that
// fails any scenario whose goodbye speak text follows an unanswered question,
// and scenario 11 (clean-goodbye), where the caller asks the opening hours
// and then says goodbye politely.

import test from "node:test";
import assert from "node:assert/strict";

import { GOODBYE_TEXT, earlyGoodbyeTurns, extractConversation, scenarios } from "../chat-test.ts";
import type { TranscriptEntry } from "../chat-test.ts";
import { CARE_ASSISTANT_ID_PLACEHOLDER } from "../config.ts";
import { buildEdges, N } from "../workflow.ts";

type Message = Record<string, unknown>;

const t = (role: TranscriptEntry["role"], text: string): TranscriptEntry => ({
  role,
  text,
  toolCall: null,
});

test("the goodbye edges demand the caller's own farewell, and share one condition", () => {
  const goodbyeEdges = buildEdges(CARE_ASSISTANT_ID_PLACEHOLDER).filter(
    (e) => e.target.type === "node" && e.target.node_id === N.goodbye,
  );
  // intent, faq, verify, verify_other, service and reschedule all route to
  // goodbye; the escalate node is gone (spec 27: those callers are handed to
  // the care assistant), and the two verification steps gained their exits in
  // spec 38.
  assert.equal(goodbyeEdges.length, 6);
  const prompts = goodbyeEdges.map((e) => {
    assert.equal(e.condition.type, "llm", `${e.id} must be an llm edge`);
    return e.condition.type === "llm" ? e.condition.prompt : "";
  });
  for (const p of prompts) {
    // Only the caller's own most recent message counts.
    assert.match(p, /caller's own most recent message/);
    assert.match(p, /goodbye|declines more help|finished/);
    // A completed booking or ticket is not enough...
    assert.match(p, /not enough/);
    // ...and never over an unanswered question.
    assert.match(p, /Never/);
    assert.match(p, /asked something the caller has not answered/);
  }
  // All goodbye edges share the isDone condition.
  assert.equal(new Set(prompts).size, 1, "all goodbye edges share the isDone condition");
});

test("the goodbye rule rejects the live failure: goodbye over an unanswered question", () => {
  // The transcript as it went live: the assistant asked and, with no caller
  // message in between, said goodbye itself.
  const relapse = extractConversation(
    [
      { role: "user", text: "thanks, that's all" },
      { role: "assistant", text: "Is there anything else I can help with?" },
      { role: "assistant", text: GOODBYE_TEXT },
    ],
    ["thanks, that's all"],
  );
  assert.deepEqual(relapse.earlyGoodbyeTurns, [0]);
  assert.deepEqual(earlyGoodbyeTurns(relapse.transcript), [0]);
});

test("a goodbye after the caller's own farewell is fine", () => {
  const clean = extractConversation(
    [
      { role: "user", text: "What are your opening hours?" },
      { role: "assistant", text: "We're open 8am to 8pm, Monday to Saturday. Anything else?" },
      { role: "user", text: "No, that's all, thank you. Bye." },
      { role: "assistant", text: GOODBYE_TEXT },
    ],
    ["What are your opening hours?", "No, that's all, thank you. Bye."],
  );
  assert.deepEqual(clean.earlyGoodbyeTurns, []);
});

test("no goodbye text at all is fine", () => {
  const noGoodbye: TranscriptEntry[] = [
    t("user", "What are your opening hours?"),
    t("assistant", "We're open 8am to 8pm, Monday to Saturday. Anything else?"),
  ];
  assert.deepEqual(earlyGoodbyeTurns(noGoodbye), []);
});

test("a tool result between the question and the goodbye answers nothing", () => {
  const withTool: TranscriptEntry[] = [
    t("user", "please move my parcel"),
    t("assistant", "One moment — which delivery day suits you?"),
    t("tool", '{"ok":true,"slots":[]}'),
    t("assistant", GOODBYE_TEXT),
  ];
  assert.deepEqual(earlyGoodbyeTurns(withTool), [0]);
});

test("the caller's reply clears the rule even after a question", () => {
  const answered: TranscriptEntry[] = [
    t("user", "please move my parcel"),
    t("assistant", "One moment — which delivery day suits you?"),
    t("user", "Tuesday morning please, and that's all. Bye."),
    t("assistant", GOODBYE_TEXT),
  ];
  assert.deepEqual(earlyGoodbyeTurns(answered), []);
});

test("an early goodbye in a later turn reports that turn", () => {
  const two: TranscriptEntry[] = [
    t("user", "one"),
    t("assistant", "Reply one."),
    t("user", "two"),
    t("assistant", "Anything else?"),
    t("assistant", GOODBYE_TEXT),
  ];
  assert.deepEqual(earlyGoodbyeTurns(two), [1]);
});

const scenario11 = scenarios.find((s) => s.id === 11);

test("scenario 11 clean-goodbye asks the opening hours, then says goodbye politely", () => {
  assert.ok(scenario11 !== undefined, "scenario 11 exists");
  assert.equal(scenario11!.name, "clean-goodbye");
  assert.deepEqual(scenario11!.turns, [
    "What are your opening hours?",
    "No, that's all, thank you. Bye.",
  ]);
});

test("scenario 11 passes when the goodbye speak text follows the caller's farewell", () => {
  const list: Message[] = [
    { role: "user", text: scenario11!.turns[0] },
    { role: "assistant", text: "We're open 8am to 8pm, Monday to Saturday. Anything else?" },
    { role: "user", text: scenario11!.turns[1] },
    { role: "assistant", text: GOODBYE_TEXT },
  ];
  const conv = extractConversation(list, scenario11!.turns);
  assert.deepEqual(scenario11!.assert(conv), { ok: true, detail: null });
  assert.deepEqual(conv.earlyGoodbyeTurns, []);
});

test("scenario 11 fails when the goodbye speak text never appears", () => {
  const list: Message[] = [
    { role: "user", text: scenario11!.turns[0] },
    { role: "assistant", text: "We're open 8am to 8pm, Monday to Saturday." },
    { role: "user", text: scenario11!.turns[1] },
    { role: "assistant", text: "Thanks for calling Merlion Parcel!" },
  ];
  const outcome = scenario11!.assert(extractConversation(list, scenario11!.turns));
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail ?? "", /goodbye speak text never appeared/);
});

test("scenario 11 fails on the old behaviour: the goodbye follows its own question", () => {
  const list: Message[] = [
    { role: "user", text: scenario11!.turns[0] },
    { role: "assistant", text: "We're open 8am to 8pm, Monday to Saturday." },
    { role: "user", text: scenario11!.turns[1] },
    { role: "assistant", text: "Is there anything else I can help with?" },
    { role: "assistant", text: GOODBYE_TEXT },
  ];
  const conv = extractConversation(list, scenario11!.turns);
  assert.deepEqual(conv.earlyGoodbyeTurns, [1]);
  assert.deepEqual(scenario11!.assert(conv), { ok: true, detail: null }); // the goodbye did appear
  // ...and the universal run-level rule would fail it regardless of the
  // scenario's own assertion, which is exactly what the runOne check adds.
});
