// Spec 24 tests (assistant side): one COMPANY_FACTS source feeds both the
// base instructions and the FAQ step's prompt (the intent step must know the
// facts, because on chat the first reply comes from there before any edge to
// the FAQ step is judged), the pure hours-reply helper accepts 8am/8 am/eight
// and 8pm/8 pm/eight and rejects the live bad reply, and scenarios 5 and 11
// fail when the hours question goes unanswered.

import test from "node:test";
import assert from "node:assert/strict";

import { COMPANY_FACTS, companyFactsSentence } from "../facts.ts";
import { BASE_INSTRUCTIONS } from "../config.ts";
import { buildNodes, buildCareNodes, CARE_NODES, N } from "../workflow.ts";
import {
  GOODBYE_TEXT,
  HOURS_QUESTION,
  extractConversation,
  missingHoursTurns,
  replyGivesHours,
  scenarios,
} from "../chat-test.ts";
import type { TranscriptEntry } from "../chat-test.ts";

type Message = Record<string, unknown>;

const nodes = buildNodes("<shared-tool-id>");
const nodeById = new Map(nodes.map((n) => [n.id, n]));

function faqInstructions(): string {
  const node = nodeById.get(N.faq);
  assert.ok(node !== undefined && node.type === "prompt", "the FAQ prompt node exists");
  return node.instructions;
}

function speakText(id: string): string {
  const node = nodeById.get(id);
  assert.ok(node !== undefined && node.type === "speak", `speak node ${id} exists`);
  return node.message;
}

function careNodeInstructions(id: string): string {
  const node = buildCareNodes("<shared-tool-id>").find((n) => n.id === id);
  assert.ok(node !== undefined && node.type === "prompt", `care prompt node ${id} exists`);
  return node.instructions;
}

test("COMPANY_FACTS holds hours, delivery windows, no Sunday delivery, reschedule rule", () => {
  assert.match(COMPANY_FACTS.hours, /8am to 8pm/);
  assert.match(COMPANY_FACTS.hours, /Monday to Saturday/);
  assert.match(COMPANY_FACTS.deliveryWindows, /9am to 1pm and 2pm to 6pm/);
  assert.match(COMPANY_FACTS.noSundayDelivery, /no delivery on Sunday/);
  assert.match(COMPANY_FACTS.rescheduleRule, /rescheduled any time until it goes out for delivery/);
});

test("BASE_INSTRUCTIONS states the facts from the one source", () => {
  assert.match(BASE_INSTRUCTIONS, /Company facts/);
  assert.ok(
    BASE_INSTRUCTIONS.includes(companyFactsSentence()),
    "the base instructions use the facts sentence",
  );
  assert.ok(BASE_INSTRUCTIONS.includes(COMPANY_FACTS.hours));
  assert.ok(BASE_INSTRUCTIONS.includes(COMPANY_FACTS.deliveryWindows));
});

test("the FAQ prompt states the facts from the one source", () => {
  const instructions = faqInstructions();
  assert.match(instructions, /using only these facts/);
  assert.ok(instructions.includes(companyFactsSentence()), "the FAQ prompt uses the facts sentence");
  assert.match(instructions, /Answer briefly in plain words, then ask if there is anything else/);
});

test("the speak nodes that name the hours take them from COMPANY_FACTS", () => {
  assert.ok(speakText(N.resched_off).includes(COMPANY_FACTS.hours));
  assert.ok(faqInstructions().includes(COMPANY_FACTS.hours));
  // Spec 27: the escalation step is the care assistant's c_care prompt; its
  // ring-back wording names the hours too.
  const careText = careNodeInstructions(CARE_NODES.care);
  assert.ok(careText.includes(COMPANY_FACTS.hours));
});

test("the facts sentence itself satisfies the hours helper", () => {
  assert.equal(replyGivesHours(`Opening hours are ${COMPANY_FACTS.hours}.`), true);
});

test("the hours helper rejects the live bad reply", () => {
  assert.equal(replyGivesHours("I don't have our opening hours to hand"), false);
});

test("the hours helper accepts 8am, 8 am and eight for opening and closing", () => {
  for (const reply of [
    "We are open 8am to 8pm, Monday to Saturday.",
    "We're open 8 am to 8 pm.",
    "We open at eight in the morning and close at eight at night.",
    "Open eight to eight, Monday to Saturday.",
    "8AM until 8PM.",
    "Opening hours are 8am to 8pm, Monday to Saturday; no delivery on Sunday.",
  ]) {
    assert.equal(replyGivesHours(reply), true, reply);
  }
});

test("the hours helper rejects replies without both hours", () => {
  for (const reply of [
    "",
    "We're open 8am.", // opening only
    "We close at 8pm.", // closing only
    "Deliveries run 9am to 1pm and 2pm to 6pm.", // delivery windows, not the hours
    "There is no delivery on Sunday.",
    "Let me check that for you.",
  ]) {
    assert.equal(replyGivesHours(reply), false, reply);
  }
});

function transcript(hoursReply: string): TranscriptEntry[] {
  return [
    { role: "user", text: HOURS_QUESTION, toolCall: null },
    { role: "assistant", text: hoursReply, toolCall: null },
  ];
}

test("missingHoursTurns reports the turn whose reply lacks the hours", () => {
  const conv = extractConversation(
    [
      { role: "user", text: HOURS_QUESTION },
      { role: "assistant", text: "I don't have our opening hours to hand. Anything else?" },
      { role: "user", text: "Can you deliver on Sunday?" },
      { role: "assistant", text: "No, there is no delivery on Sunday. Anything else?" },
    ],
    [HOURS_QUESTION, "Can you deliver on Sunday?"],
  );
  assert.deepEqual(missingHoursTurns(conv), [0]);
});

test("missingHoursTurns passes when the reply gives the hours", () => {
  const conv = extractConversation(
    [
      { role: "user", text: HOURS_QUESTION },
      { role: "assistant", text: "We're open 8am to 8pm, Monday to Saturday. Anything else?" },
    ],
    [HOURS_QUESTION],
  );
  assert.deepEqual(missingHoursTurns(conv), []);
});

test("missingHoursTurns reports a hours question that got no text reply at all", () => {
  const conv = extractConversation(
    [
      { role: "user", text: HOURS_QUESTION },
      {
        role: "assistant",
        text: "",
        tool_calls: [{ id: "t1", type: "function", function: { name: "verify_caller", arguments: "{}" } }],
      },
      { role: "tool", text: '{"ok":true,"verified":"yes"}', tool_call_id: "t1" },
      { role: "assistant", text: "Verified. What would you like to know?" },
      { role: "user", text: "What are your opening hours?" },
    ],
    [HOURS_QUESTION, "What are your opening hours?"],
  );
  // Turn 0: the first text reply ("Verified. What would you like to know?")
  // gives no hours. Turn 1: the question ends the run with no reply.
  assert.deepEqual(missingHoursTurns(conv), [0, 1]);
});

const scenario5 = scenarios.find((s) => s.id === 5);
const scenario11 = scenarios.find((s) => s.id === 11);

test("scenario 5 asks the hours first and scenario 11 then says goodbye", () => {
  assert.ok(scenario5 !== undefined && scenario11 !== undefined);
  assert.equal(scenario5!.name, "faq-only");
  assert.equal(scenario5!.turns[0], HOURS_QUESTION);
  assert.equal(scenario11!.name, "clean-goodbye");
  assert.equal(scenario11!.turns[0], HOURS_QUESTION);
});

test("scenario 5 passes when the first reply gives the hours", () => {
  const conv = extractConversation(
    [
      { role: "user", text: scenario5!.turns[0] },
      { role: "assistant", text: "We're open 8am to 8pm, Monday to Saturday. Anything else?" },
      { role: "user", text: scenario5!.turns[1] },
      { role: "assistant", text: "No, there is no delivery on Sunday. Anything else?" },
    ],
    scenario5!.turns,
  );
  assert.deepEqual(scenario5!.assert(conv), { ok: true, detail: null });
});

test("scenario 5 fails on the live bad reply: the hours were not given", () => {
  const conv = extractConversation(
    [
      { role: "user", text: scenario5!.turns[0] },
      { role: "assistant", text: "I don't have our opening hours to hand. Anything else?" },
      { role: "user", text: scenario5!.turns[1] },
      { role: "assistant", text: "No, there is no delivery on Sunday. Anything else?" },
    ],
    scenario5!.turns,
  );
  const outcome = scenario5!.assert(conv);
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail ?? "", /turn\(s\) 1 did not give the opening hours/);
});

test("scenario 11 passes with the hours and a goodbye after the farewell", () => {
  const conv = extractConversation(
    [
      { role: "user", text: scenario11!.turns[0] },
      { role: "assistant", text: "We're open 8am to 8pm, Monday to Saturday. Anything else?" },
      { role: "user", text: scenario11!.turns[1] },
      { role: "assistant", text: GOODBYE_TEXT },
    ],
    scenario11!.turns,
  );
  assert.deepEqual(scenario11!.assert(conv), { ok: true, detail: null });
  assert.deepEqual(conv.earlyGoodbyeTurns, []);
});

test("scenario 11 fails on the hours even when the goodbye is correct", () => {
  const conv = extractConversation(
    [
      { role: "user", text: scenario11!.turns[0] },
      { role: "assistant", text: "I don't have our opening hours to hand. Anything else?" },
      { role: "user", text: scenario11!.turns[1] },
      { role: "assistant", text: GOODBYE_TEXT },
    ],
    scenario11!.turns,
  );
  const outcome = scenario11!.assert(conv);
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail ?? "", /did not give the opening hours/);
});

test("the hours rules key on the question, not the turn number", () => {
  const conv = extractConversation(
    [
      { role: "user", text: "Hello there." },
      { role: "assistant", text: "Hello! How can I help?" },
      { role: "user", text: "What are your opening hours?" },
      { role: "assistant", text: "We open at 8am and close at 8pm, Monday to Saturday." },
      { role: "user", text: "Thanks. Bye." },
      { role: "assistant", text: GOODBYE_TEXT },
    ],
    ["Hello there.", "What are your opening hours?", "Thanks. Bye."],
  );
  assert.deepEqual(missingHoursTurns(conv), []);
});
