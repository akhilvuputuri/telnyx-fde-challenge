// Spec 21 tests (assistant side): the shared isHuman condition covers
// asking for a ticket, a complaint, a callback or a person; the reschedule
// node says when a tool reports rescheduling unavailable and offers a
// ticket instead; and chat-test scenario 10 pivots from rescheduling to
// exactly one ticket.

import test from "node:test";
import assert from "node:assert/strict";

import { CARE_ASSISTANT_ID_PLACEHOLDER } from "../config.ts";
import { buildEdges, buildNodes, N } from "../workflow.ts";
import { scenarios, extractConversation } from "../chat-test.ts";
import type { ScenarioOutcome } from "../chat-test.ts";

type Message = Record<string, unknown>;

const isHumanEdges = buildEdges(CARE_ASSISTANT_ID_PLACEHOLDER).filter(
  (e) => e.condition.type === "llm" && e.condition.prompt.includes("most recent message asks for a ticket"),
);

test("the shared isHuman condition covers ticket, complaint, callback and person", () => {
  assert.ok(isHumanEdges.length >= 6, "every prompt node routes its human edge with isHuman");
  for (const e of isHumanEdges) {
    assert.equal(e.target.type, "assistant", "every human edge hands over to the care assistant");
    if (e.target.type === "assistant") {
      assert.equal(e.target.voice_mode, "distinct");
      assert.ok(e.target.assistant_id.trim() !== "");
    }
    const prompt = e.condition.type === "llm" ? e.condition.prompt : "";
    assert.match(prompt, /person/i);
    assert.match(prompt, /ticket/i);
    assert.match(prompt, /complaint/i);
    assert.match(prompt, /callback/i);
  }
});

test("the reschedule node offers the care desk when rescheduling is off, then hands over in one sentence", () => {
  const nodes = new Map(buildNodes("tool-<shared>").map((n) => [n.id, n]));
  const reschedule = nodes.get(N.reschedule)!;
  assert.equal(reschedule.type, "prompt");
  const text = reschedule.type === "prompt" ? reschedule.instructions : "";
  assert.match(text, /says rescheduling is unavailable/);
  // The offer is back (review of spec 29): a caller whose reschedule failed
  // is offered the care desk — that caller has not asked for anything yet.
  // Once the caller asks, the one-sentence rule takes over (spec 29).
  assert.match(text, /say so and offer to pass the caller to the care desk instead/);
  assert.match(text, /reply with only the one short sentence/);
  assert.ok(!/raise a ticket/i.test(text), "the main assistant cannot offer a ticket any more");
  // The node keeps its tool guidance; no forbidding instructions were added.
  // Wording B (spec 33 correction) adds the hand-over wording with "saying it
  // without calling it" — an instruction to call the transition tool, not a
  // tool ban — and forbids only reaching the care desk through a parcel or
  // booking tool.
  assert.match(text, /[Cc]all list_delivery_slots/);
  assert.doesNotMatch(text, /do not call|never call|do not use tools|no tools/i);
});

// The scenario-10 fixture: user turns plus ticket results, sniffed by shape.
function ticketsTranscript(ids: string[], ok = true): Message[] {
  const turns = scenarios.find((s) => s.id === 10)!.turns;
  const msgs: Message[] = [];
  turns.forEach((turn, i) => {
    msgs.push({ role: "user", text: turn });
    if (i < ids.length) {
      msgs.push({ role: "assistant", text: `One moment. (${i + 1})` });
      msgs.push({
        role: "tool",
        text: JSON.stringify({
          ok,
          ticket_id: ids[i]!,
          created: true,
          escalation_reason: "caller asked",
          summary: "needs a delivery next week",
          say: `Ticket ${ids[i]}.`,
        }),
      });
    } else {
      msgs.push({ role: "assistant", text: `Reply ${i + 1}.` });
    }
  });
  return msgs;
}

const scenario10 = scenarios.find((s) => s.id === 10);

test("scenario 10 verifies MP1003 / 820145 and pivots with the prescribed sentence", () => {
  assert.ok(scenario10 !== undefined, "scenario 10 exists");
  assert.equal(scenario10!.name, "ticket-while-rescheduling");
  assert.ok(scenario10!.turns.some((t) => t.includes("M P one zero zero three")));
  assert.ok(scenario10!.turns.some((t) => t.includes("eight two zero one four five")));
  assert.ok(
    scenario10!.turns.some((t) =>
      t.includes("Actually, please raise a ticket for me instead: I need a delivery next week."),
    ),
  );
});

// The conversation the platform records after each turn: the hand-over to the
// care assistant lands before the last two turns (spec 27).
const careFrom = (turn: number): string[] =>
  scenario10!.turns.map((_, i) => (i >= turn ? "care" : "main"));

test("scenario 10 passes on one ok ticket and fails otherwise", () => {
  const passing: ScenarioOutcome = scenario10!.assert(
    extractConversation(ticketsTranscript(["TK-8801"]), scenario10!.turns, careFrom(2)),
  );
  assert.deepEqual(passing, { ok: true, detail: null });

  // Two different ticket ids must fail the scenario.
  const twoIds = scenario10!.assert(
    extractConversation(ticketsTranscript(["TK-8801", "TK-8802"]), scenario10!.turns, careFrom(2)),
  );
  assert.equal(twoIds.ok, false);
  assert.match(twoIds.detail ?? "", /exactly one ticket/);

  // A failed ticket call must fail too.
  const failed = scenario10!.assert(
    extractConversation(ticketsTranscript(["TK-8801"], false), scenario10!.turns, careFrom(2)),
  );
  assert.equal(failed.ok, false);
  assert.match(failed.detail ?? "", /failed/);

  // No ticket call at all must fail.
  const none = scenario10!.assert(
    extractConversation(
      scenario10!.turns.map((t, i) => ({ role: "assistant", text: `Reply ${i + 1}.` })),
      scenario10!.turns,
      careFrom(2),
    ),
  );
  assert.equal(none.ok, false);
  assert.match(none.detail ?? "", /never called/);

  // A ticket is not enough: if the conversation never reached the care
  // assistant, the scenario fails on the hand-over, not the ticket.
  const notOnCare = scenario10!.assert(
    extractConversation(ticketsTranscript(["TK-8801"]), scenario10!.turns, ["main", "main", "main", "main"]),
  );
  assert.equal(notOnCare.ok, false);
  assert.match(notOnCare.detail ?? "", /expected the care assistant/);
});
