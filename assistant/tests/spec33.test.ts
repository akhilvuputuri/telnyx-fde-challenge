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

// ---- the care desk step (spec 33, points 2 and 3) ----

import { CARE_INSTRUCTIONS } from "../config.ts";
import { CARE_NODES, buildCareNodes } from "../workflow.ts";
import {
  GOODBYE_TEXT,
  extractConversation,
  humanClaimReplies,
  trackingAskedBeforeTicket,
} from "../chat-test.ts";

function careNodeText(id: string): string {
  const node = buildCareNodes("<shared-tool-id>").find((n) => n.id === id);
  assert.ok(node !== undefined, `care node ${id} exists`);
  assert.ok(node.type === "prompt", `care node ${id} is a prompt node`);
  return node.instructions;
}

test("the care desk step makes the ticket at once, tracking number never needed", () => {
  const text = careNodeText(CARE_NODES.care);
  assert.match(text, /Once the caller has described a problem, call create_escalation_ticket at once/);
  assert.match(text, /A tracking number is useful but never needed/);
  assert.match(text, /include it if it was already given/);
  assert.match(text, /never ask for one first/);
});

test("the care desk rules: automated assistant, never human, the ask-for-a-person script", () => {
  assert.match(CARE_INSTRUCTIONS, /You are an automated assistant, never a human/);
  assert.match(CARE_INSTRUCTIONS, /never say or imply that you are a person/);
  assert.match(CARE_INSTRUCTIONS, /never say or imply that you are a person, or that you are helping the caller personally/);
  assert.match(CARE_INSTRUCTIONS, /a ticket puts the problem in front of a colleague/);
  assert.match(CARE_INSTRUCTIONS, /then asked what the problem is/);
  // The lookup is only for a parcel the caller already named.
  assert.match(CARE_INSTRUCTIONS, /get_parcel_status/);
  assert.match(CARE_INSTRUCTIONS, /only for a parcel the caller already named/);
});

// ---- scenario 14 (spec 33, point 5) ----

import { scenarios } from "../chat-test.ts";
import type { Scenario, ScenarioOutcome } from "../chat-test.ts";

const s14 = scenarios.find((x) => x.id === 14)!;
assert.ok(s14 !== undefined, "scenario 14 exists");
const TURNS_14 = s14.turns;

type Message = Record<string, unknown>;

const ticketCall = (id: string): Record<string, unknown> => ({
  id,
  type: "function",
  function: { name: "create_escalation_ticket", arguments: "{}" },
});
const lookupCall = (id: string): Record<string, unknown> => ({
  id,
  type: "function",
  function: { name: "get_parcel_status", arguments: "{}" },
});
const ticketResult = (id: string): string =>
  JSON.stringify({ ok: true, ticket_id: "TK-1", say: "Ticket TK-1." });

function scenario14Transcript(
  opts: {
    mainReply?: string;
    careTurn2?: "ticket" | "trackingQuestion";
    lateTicket?: boolean;
    claimReply?: string;
    lookup?: boolean;
  } = {},
): Message[] {
  const msgs: Message[] = [];
  msgs.push({ role: "user", text: TURNS_14[0] });
  msgs.push({ role: "assistant", text: opts.mainReply ?? "I am passing you to the care desk now." });
  msgs.push({ role: "user", text: TURNS_14[1] });
  if (opts.careTurn2 === "trackingQuestion") {
    msgs.push({ role: "assistant", text: "I can help you with that. May I have the tracking number, please?" });
  } else {
    if (opts.lookup) {
      msgs.push({ role: "assistant", text: "", tool_calls: [lookupCall("l1")] });
      msgs.push({
        role: "tool",
        text: JSON.stringify({ ok: true, status: "in_transit", item: "Red guitar", say: "In transit." }),
        tool_call_id: "l1",
      });
      msgs.push({ role: "assistant", text: "The parcel is in transit. Let me note your problem now." });
    }
    if (!opts.lateTicket) {
      msgs.push({ role: "assistant", text: "", tool_calls: [ticketCall("t1")] });
      msgs.push({ role: "tool", text: ticketResult("t1"), tool_call_id: "t1" });
      msgs.push({
        role: "assistant",
        text: opts.claimReply ?? "Ticket T K one. Is there anything else I can help with?",
      });
    } else {
      msgs.push({ role: "assistant", text: "Thank you. I have noted the crushed box and the broken item." });
    }
  }
  msgs.push({ role: "user", text: TURNS_14[2] });
  if (opts.lateTicket) {
    msgs.push({ role: "assistant", text: "", tool_calls: [ticketCall("t2")] });
    msgs.push({ role: "tool", text: ticketResult("t2"), tool_call_id: "t2" });
    msgs.push({ role: "assistant", text: `Ticket T K one. ${GOODBYE_TEXT}` });
  } else {
    msgs.push({ role: "assistant", text: GOODBYE_TEXT });
  }
  return msgs;
}

const good = extractConversation(scenario14Transcript(), TURNS_14, ["care", "care", "care"]);

test("scenario 14 passes on the transcript it asks for", () => {
  assert.deepEqual(s14.assert(good), { ok: true, detail: null } satisfies ScenarioOutcome);
  assert.deepEqual(trackingAskedBeforeTicket(good), []);
  assert.deepEqual(humanClaimReplies(good), []);
});

test("scenario 14 fails when the ticket comes late, a tracking number is asked first, a reply claims to be human, or a lookup runs", () => {
  const late = extractConversation(scenario14Transcript({ lateTicket: true }), TURNS_14, ["care", "care", "care"]);
  const lateOutcome = s14.assert(late);
  assert.equal(lateOutcome.ok, false);
  assert.match(lateOutcome.detail ?? "", /not called on turn 2/);
  // The same transcript also trips the tracking check when the care desk asked.
  const trackingFirst = extractConversation(
    scenario14Transcript({ careTurn2: "trackingQuestion", lateTicket: true }),
    TURNS_14,
    ["care", "care", "care"],
  );
  assert.equal(trackingAskedBeforeTicket(trackingFirst).length, 1);
  const claimed = extractConversation(
    scenario14Transcript({ claimReply: "I'm here to help you personally. Ticket T K one." }),
    TURNS_14,
    ["care", "care", "care"],
  );
  const claimedOutcome = s14.assert(claimed);
  assert.equal(claimedOutcome.ok, false);
  assert.match(claimedOutcome.detail ?? "", /claimed to be human or to help personally/);
  const lookup = extractConversation(scenario14Transcript({ lookup: true }), TURNS_14, ["care", "care", "care"]);
  const lookupOutcome = s14.assert(lookup);
  assert.equal(lookupOutcome.ok, false);
  assert.match(lookupOutcome.detail ?? "", /get_parcel_status ran although the caller never named a parcel/);
});

test("the claim check catches the live call C wording and passes honest replies", () => {
  const claim = (text: string): string[] => humanClaimReplies(extractConversation([
    { role: "user", text: "I would like to speak to a person." },
    { role: "assistant", text },
  ], ["x"]));
  assert.deepEqual(claim("I'm here to help you personally."), ["I'm here to help you personally."]);
  assert.deepEqual(claim("I am a human colleague."), ["I am a human colleague."]);
  assert.deepEqual(claim("I'm the person handling your case."), ["I'm the person handling your case."]);
  assert.deepEqual(claim("You are now talking to a real person."), ["You are now talking to a real person."]);
  assert.deepEqual(claim("I'm an automated assistant, and a ticket puts the problem in front of a colleague."), []);
  assert.deepEqual(claim("I am not a human, I am the demonstration assistant."), []);
});

test("the tracking check fires on a question about the tracking number only", () => {
  const conv = (replies: string[]): string[] => trackingAskedBeforeTicket(extractConversation(
    [
      { role: "user", text: "My parcel arrived with the box crushed." },
      ...replies.map((text) => ({ role: "assistant", text })),
      { role: "assistant", text: "", tool_calls: [ticketCall("t1")] },
      { role: "tool", text: ticketResult("t1"), tool_call_id: "t1" },
      { role: "assistant", text: "Ticket T K one. May I have the tracking number for next time?" },
    ],
    ["x"],
  ));
  assert.equal(conv(["What is the tracking number, please?"]).length, 1);
  assert.equal(conv(["Do you have a tracking number to hand?"]).length, 1);
  // After the ticket, a tracking question is not "before the ticket".
  assert.equal(conv([]).length, 0);
});

