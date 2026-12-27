// Spec 23 tests (assistant side): the stored `verified` value can leave the
// intent node through the same expression edges as verify's (a tool call can
// land while the graph is still in intent), the base instructions carry the
// booking rules that keep the explicit yes separate from the request, and
// chat-test scenario 12 fails a booking confirmed on a yes said in advance.

import test from "node:test";
import assert from "node:assert/strict";

import { BASE_INSTRUCTIONS, CARE_ASSISTANT_ID_PLACEHOLDER } from "../config.ts";
import { buildEdges, N } from "../workflow.ts";
import { extractConversation, scenarios } from "../chat-test.ts";
import type { ScenarioOutcome } from "../chat-test.ts";

type Message = Record<string, unknown>;

const byId = new Map(buildEdges(CARE_ASSISTANT_ID_PLACEHOLDER).map((e) => [e.id, e]));

test("the verified expression edges leave intent as well as verify", () => {
  const service = byId.get("e_intent_service_expr");
  const locked = byId.get("e_intent_locked_expr");
  assert.ok(service !== undefined && locked !== undefined, "both intent edges exist");
  for (const [edge, value, to] of [
    [service, "yes", N.service],
    [locked, "locked", N.locked],
  ] as const) {
    assert.equal(edge!.start_node_id, N.intent, `${edge!.id} leaves intent`);
    assert.ok(edge!.target.type === "node" && edge!.target.node_id === to, `${edge!.id} targets the right node`);
    assert.equal(edge!.condition.type, "expression");
    if (edge!.condition.type !== "expression") continue;
    const expr = edge!.condition.expression;
    assert.deepEqual(expr, {
      type: "comparison",
      op: "==",
      left: { type: "variable", name: "verified" },
      right: { type: "string_literal", value },
    });
  }
  // LLM and default edges stay after the expression edges for intent.
  const order = buildEdges(CARE_ASSISTANT_ID_PLACEHOLDER).filter((e) => e.start_node_id === N.intent);
  assert.equal(order[0]!.condition.type, "expression");
  assert.equal(order[1]!.condition.type, "expression");
});

test("BASE_INSTRUCTIONS carries booking rules that keep the explicit yes separate", () => {
  assert.match(BASE_INSTRUCTIONS, /Booking rules/);
  assert.match(BASE_INSTRUCTIONS, /first read those windows out to the caller and let the caller choose/);
  assert.match(BASE_INSTRUCTIONS, /read the chosen window back to the caller, and stop there: wait for the caller to answer/);
  assert.match(BASE_INSTRUCTIONS, /only after the caller has said yes to that window in a later message/);
  assert.match(BASE_INSTRUCTIONS, /does not count as that yes/);
  // The rules govern the booking sequence; they must not forbid tools in
  // general terms, because on calls every LLM edge is offered as a tool and
  // a tool ban silently stops workflow routing.
  assert.doesNotMatch(BASE_INSTRUCTIONS, /do not call tools|never call tools|without calling tools/i);
});

const scenario12 = scenarios.find((s) => s.id === 12);

test("scenario 12 verifies MP1003 / 820145 and forbids the booking in that same turn", () => {
  assert.ok(scenario12 !== undefined, "scenario 12 exists");
  assert.equal(scenario12!.name, "yes-in-advance");
  assert.equal(scenario12!.turns.length, 2);
  assert.match(scenario12!.turns[0]!, /M P one zero zero three/);
  assert.match(scenario12!.turns[0]!, /eight two zero one four five/);
  assert.match(scenario12!.turns[0]!, /Pick any of the times you have and yes, confirm it/);
  assert.deepEqual(scenario12!.turns[1], "Yes, that one is fine.");
});

function scenario12Transcript(withEarlyConfirm: boolean): Message[] {
  const s = scenario12!;
  const firstCalls = [
    { id: "c1", name: "verify_caller", result: { ok: true, verified: "yes", tracking_number: "MP1003", first_name: "Mei", say: "Thanks Mei." } },
    { id: "c2", name: "list_delivery_slots", result: { ok: true, tracking_number: "MP1003", slots: [{ slot_id: "2026-12-29_am_central", label: "Tuesday 9am to 1pm", places_left: 2 }], current_slot_label: null, say: "I have Tuesday 9am to 1pm." } },
    { id: "c3", name: "hold_slot", result: { ok: true, tracking_number: "MP1003", slot_id: "2026-12-29_am_central", label: "Tuesday 9am to 1pm", held_seconds: 180, say: "Hold placed." } },
    ...(withEarlyConfirm
      ? [{ id: "c4", name: "confirm_reschedule", result: { ok: true, tracking_number: "MP1003", slot_id: "2026-12-29_am_central", label: "Tuesday 9am to 1pm", previous_slot_id: null, say: "Booked." } }]
      : []),
  ];
  const msgs: Message[] = [{ role: "user", text: s.turns[0] }];
  msgs.push({
    role: "assistant",
    text: "",
    tool_calls: firstCalls.map((c) => ({
      id: c.id,
      type: "function",
      function: { name: c.name, arguments: "{}" },
    })),
  });
  for (const c of firstCalls) {
    msgs.push({ role: "tool", text: JSON.stringify(c.result), tool_call_id: c.id });
  }
  msgs.push({
    role: "assistant",
    text: "Thank you Mei. I have Tuesday 9am to 1pm for MP1003 — shall I book it?",
  });
  msgs.push({ role: "user", text: s.turns[1] });
  msgs.push({ role: "assistant", text: "All set, Tuesday 9am to 1pm it is." });
  if (withEarlyConfirm) {
    msgs.push({
      role: "assistant",
      text: "",
      tool_calls: [{ id: "c5", type: "function", function: { name: "confirm_reschedule", arguments: "{}" } }],
    });
    msgs.push({ role: "tool", text: JSON.stringify({ ok: true, idempotent: true, say: "Booked." }), tool_call_id: "c5" });
  }
  return msgs;
}

test("scenario 12 passes when confirm_reschedule waits for the later yes", () => {
  const conv = extractConversation(scenario12Transcript(false), scenario12!.turns);
  const outcome: ScenarioOutcome = scenario12!.assert(conv);
  assert.deepEqual(outcome, { ok: true, detail: null });
  // The turn attribution the assertion relies on: all first-turn calls sit in
  // turn 0; the second turn's reply books nothing, so no call is attributed
  // to turn 1 here.
  assert.deepEqual(conv.callTurns, [0, 0, 0]);
});

test("scenario 12 fails when the booking is confirmed on the yes said in advance", () => {
  const conv = extractConversation(scenario12Transcript(true), scenario12!.turns);
  const outcome = scenario12!.assert(conv);
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail ?? "", /confirm_reschedule ran in the yes-in-advance turn/);
  assert.deepEqual(conv.callTurns, [0, 0, 0, 0, 1]);
});

test("scenario 12 fails when verification never succeeded", () => {
  const msgs = scenario12Transcript(false).map((m) =>
    m.role === "tool" && (m as { tool_call_id?: string }).tool_call_id === "c1"
      ? { role: "tool", text: JSON.stringify({ ok: true, verified: "no", say: "No match." }), tool_call_id: "c1" }
      : m,
  );
  const conv = extractConversation(msgs, scenario12!.turns);
  const outcome = scenario12!.assert(conv);
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail ?? "", /never returned verified yes/);
});
