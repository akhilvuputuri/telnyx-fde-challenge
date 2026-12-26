// Tests for the chat-test message interpretation (spec 13): tool results are
// paired to their calls by `tool_call_id` (or, failing that, by result
// shape), never by ordering — ordering broke once workflow transitions also
// appeared as tool calls. Scenario 5's "no MCP tool called" assertion must
// count MCP tools only, and a turn whose assistant reply never came back
// non-empty must fail the scenario.

import test from "node:test";
import assert from "node:assert/strict";

import {
  extractConversation,
  isMcpToolName,
  mcpCallCount,
  normalizeToolName,
  parseToolResult,
  resultsOf,
  toolCallIdOf,
} from "../chat-test.ts";

type Message = Record<string, unknown>;

const verifyYes = (text: string): string =>
  JSON.stringify({
    ok: true,
    verified: "yes",
    tracking_number: "MP1002",
    first_name: "Wei",
    say: text,
  });

function assistantToolCalls(calls: Array<{ id: string; name: string }>): Message {
  return {
    role: "assistant",
    text: "",
    tool_calls: calls.map((c) => ({
      id: c.id,
      type: "function",
      function: { name: c.name, arguments: "{}" },
    })),
  };
}

function toolResult(text: string, toolCallId?: string, inMetadata = false): Message {
  const m: Message = { role: "tool", text };
  if (toolCallId !== undefined) {
    if (inMetadata) m["metadata"] = { tool_call_id: toolCallId };
    else m["tool_call_id"] = toolCallId;
  }
  return m;
}

test("tool names are normalized; transitions keep their raw names", () => {
  assert.equal(normalizeToolName("verify_caller"), "verify_caller");
  assert.equal(normalizeToolName("merlion-parcel-mcp__verify_caller"), "verify_caller");
  assert.equal(normalizeToolName("merlion-parcel-mcp.create_escalation_ticket"), "create_escalation_ticket");
  assert.equal(normalizeToolName("anything-verify_caller"), "verify_caller");
  assert.equal(normalizeToolName("transition__e_intent_verify"), "transition__e_intent_verify");
  assert.ok(isMcpToolName("verify_caller"));
  assert.ok(!isMcpToolName("transition__e_intent_verify"));
});

test("tool_call_id pairing survives result order shuffled across calls", () => {
  // One assistant message with an MCP call and a transition call; the
  // transition's result is recorded first. Order-pairing would have named
  // the transition's result as verify_caller.
  const list: Message[] = [
    { role: "user", text: "track my parcel" },
    assistantToolCalls([
      { id: "call-1", name: "merlion-parcel-mcp__verify_caller" },
      { id: "call-2", name: "transition__e_intent_verify" },
    ]),
    toolResult(JSON.stringify({ ok: true, moved_to_node: "n_verify" }), "call-2"),
    toolResult(verifyYes("Thank you Wei."), "call-1"),
    { role: "assistant", text: "Thank you Wei. I've verified you for parcel MP1002." },
  ];
  const conversation = extractConversation(list, ["track my parcel"]);

  const verified = resultsOf(conversation, "verify_caller");
  assert.equal(verified.length, 1);
  assert.equal(verified[0]!["verified"], "yes");
  assert.equal(verified[0]!["first_name"], "Wei");
  // The transition's result is not attributed to any MCP tool.
  assert.equal(conversation.results.filter((r) => r.name === "verify_caller").length, 1);
  assert.ok(conversation.results.every((r) => r.name === null || isMcpToolName(r.name) || r.name.startsWith("transition__")));
});

test("results without a tool_call_id fall back to their shape", () => {
  const statusResult = JSON.stringify({
    ok: true,
    tracking_number: "MP1002",
    recipient_name: "Wei Tan",
    item: "box of documents",
    status: "processing",
    say: "Parcel MP1002 is still being prepared.",
  });
  const list: Message[] = [
    { role: "user", text: "what's the status" },
    { role: "assistant", text: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "get_parcel_status", arguments: "{}" } }] },
    // A transition ack with an id the map does not know: never sniffed into
    // a tool name it does not resemble.
    toolResult(JSON.stringify({ ok: true, moved_to_node: "n_faq" }), "call-unknown"),
    // No tool_call_id anywhere, but the shape is unambiguous.
    toolResult(statusResult),
    { role: "assistant", text: "It's still being prepared." },
  ];
  const conversation = extractConversation(list, ["what's the status"]);
  const statuses = resultsOf(conversation, "get_parcel_status");
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0]!["status"], "processing");
});

test("tool_call_id is found both at top level and inside metadata", () => {
  assert.equal(toolCallIdOf({ tool_call_id: "call-9" }), "call-9");
  assert.equal(toolCallIdOf({ metadata: { tool_call_id: "call-8" } }), "call-8");
  assert.equal(toolCallIdOf({}), null);
  assert.equal(toolCallIdOf({ tool_call_id: "" }), null);
});

test("MCP content wrappers are unwrapped when parsing a result", () => {
  const wrapped = JSON.stringify({
    content: [{ type: "text", text: verifyYes("Thank you.") }],
  });
  const parsed = parseToolResult(wrapped);
  assert.ok(parsed !== null);
  assert.equal(parsed["verified"], "yes");
  const bare = parseToolResult(verifyYes("Thank you."));
  assert.equal(bare!["verified"], "yes");
  assert.equal(parseToolResult("not json"), null);
});

test("scenario 5 counts MCP tools only, ignoring transitions", () => {
  const withTransitionOnly: Message[] = [
    { role: "user", text: "What are your opening hours?" },
    assistantToolCalls([{ id: "t1", name: "transition__e_intent_faq" }]),
    toolResult(JSON.stringify({ ok: true }), "t1"),
    { role: "assistant", text: "We're open 8am to 8pm, Monday to Saturday." },
  ];
  const faq = extractConversation(withTransitionOnly, ["What are your opening hours?"]);
  assert.equal(mcpCallCount(faq), 0);

  const withMcpCall: Message[] = [
    { role: "user", text: "track" },
    assistantToolCalls([{ id: "t2", name: "merlion-parcel-mcp__verify_caller" }]),
    toolResult(verifyYes("Thanks."), "t2"),
    { role: "assistant", text: "You're verified." },
  ];
  const track = extractConversation(withMcpCall, ["track"]);
  assert.equal(mcpCallCount(track), 1);
});

test("turns without a non-empty assistant reply are recorded as empty", () => {
  const list: Message[] = [
    // Opening notice: assistant text before any user message must not
    // double as a reply to turn 1.
    { role: "assistant", text: "Welcome to Merlion Parcel. This call is recorded." },
    { role: "user", text: "turn one" },
    assistantToolCalls([{ id: "t1", name: "transition__e_intent_faq" }]),
    toolResult(JSON.stringify({ ok: true }), "t1"),
    // turn one ends without any non-empty assistant text
    { role: "user", text: "turn two" },
    { role: "assistant", text: "We're open 8am to 8pm, Monday to Saturday." },
    { role: "user", text: "turn three" },
    // turn three gets no reply at all
  ];
  const conversation = extractConversation(list, ["turn one", "turn two", "turn three"]);
  assert.deepEqual(conversation.emptyReplyTurns, [0, 2]);
});
