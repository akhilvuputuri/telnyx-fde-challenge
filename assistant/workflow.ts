// The hotline's conversation workflows: two graphs, both built with small
// typed helpers that mirror the Assistants API `conversation_flow` schema.
// `validate.ts` checks them offline before any deploy.
//
// Node ids are stable (n_* in the main flow, c_* in the care assistant's);
// edge ids are stable (e_<from>_<to>_<kind>). Edges are declared per source
// node, conditions first (Telnyx evaluates variable-comparison edges in
// declaration order and defaults last). Some main-flow edges target another
// assistant instead of a node: the hand-over to the care assistant (spec 27).

import { COMPANY_FACTS, companyFactsSentence } from "./facts.ts";

// ---- API payload types (ConversationFlowReq in the Assistants API) ----

export type Expression =
  | { type: "variable"; name: string }
  | { type: "string_literal"; value: string }
  | { type: "number_literal"; value: number }
  | {
      type: "comparison";
      op: "==" | "!=" | "<" | "<=" | ">" | ">=";
      left: Expression;
      right: Expression;
    };

export type EdgeCondition =
  | { type: "llm"; prompt: string }
  | { type: "expression"; expression: Expression }
  | { type: "default" };

export interface SpeakNode {
  type: "speak";
  id: string;
  name: string;
  message: string;
}

export interface PromptNode {
  type: "prompt";
  id: string;
  name: string;
  instructions: string;
  instructions_mode: "append";
  tools_mode: "append";
}

export interface ToolFlowNode {
  type: "tool";
  id: string;
  name: string;
  shared_tool_id: string;
}

export type FlowNode = SpeakNode | PromptNode | ToolFlowNode;

// An edge either moves to a node of the same workflow, or hands the whole
// conversation over to another assistant (measured on 27 December 2026: the
// conversation id stays the same and the conversation's metadata.assistant_id
// becomes the target assistant). voice_mode "distinct" keeps each assistant's
// own voice, so the caller hears that someone else has picked up.
export interface AssistantTarget {
  type: "assistant";
  assistant_id: string;
  voice_mode: "unified" | "distinct";
}

export type EdgeTarget = { type: "node"; node_id: string } | AssistantTarget;

export interface FlowEdge {
  id: string;
  start_node_id: string;
  target: EdgeTarget;
  condition: EdgeCondition;
}

export interface ConversationFlow {
  start_node_id: string;
  nodes: FlowNode[];
  edges: FlowEdge[];
}

// ---- tiny expression builders ----

const vr = (name: string): Expression => ({ type: "variable", name });

const str = (value: string): Expression => ({ type: "string_literal", value });

const num = (value: number): Expression => ({ type: "number_literal", value });

function cmp(
  op: "==" | "!=" | "<" | "<=" | ">" | ">=",
  left: Expression,
  right: Expression,
): Expression {
  return { type: "comparison", op, left, right };
}

// ---- node builders (mode fields always explicit, per spec: append) ----

function speak(id: string, name: string, message: string): SpeakNode {
  return { type: "speak", id, name, message };
}

function prompt(id: string, name: string, instructions: string): PromptNode {
  return {
    type: "prompt",
    id,
    name,
    instructions,
    instructions_mode: "append",
    tools_mode: "append",
  };
}

function toolStep(id: string, name: string, shared_tool_id: string): ToolFlowNode {
  return { type: "tool", id, name, shared_tool_id };
}

// ---- edge builders ----

function edge(id: string, from: string, condition: EdgeCondition, to: string): FlowEdge {
  return {
    id,
    start_node_id: from,
    target: { type: "node", node_id: to },
    condition,
  };
}

function defaultEdge(id: string, from: string, to: string): FlowEdge {
  return edge(id, from, { type: "default" }, to);
}

function llmEdge(id: string, from: string, promptText: string, to: string): FlowEdge {
  return edge(id, from, { type: "llm", prompt: promptText }, to);
}

function exprEdge(id: string, from: string, expression: Expression, to: string): FlowEdge {
  return edge(id, from, { type: "expression", expression }, to);
}

// variable == string constant
function varEqEdge(
  id: string,
  from: string,
  variable: string,
  value: string,
  to: string,
): FlowEdge {
  return exprEdge(id, from, cmp("==", vr(variable), str(value)), to);
}

// Hand the conversation over to the care assistant (spec 27). The care
// assistant must already exist when the main assistant is saved; offline
// builds use config's CARE_ASSISTANT_ID_PLACEHOLDER.
function assistantEdge(id: string, from: string, condition: EdgeCondition, assistantId: string): FlowEdge {
  return {
    id,
    start_node_id: from,
    target: { type: "assistant", assistant_id: assistantId, voice_mode: "distinct" },
    condition,
  };
}

// telnyx_conversation_duration_secs >= <seconds> -> hand over to the care
// assistant. Spec 27: the escalate node is gone; the same duration rule now
// funnels every still-open step straight into the care desk.
function careTimeoutEdge(id: string, from: string, seconds: number, assistantId: string): FlowEdge {
  return assistantEdge(
    id,
    from,
    { type: "expression", expression: cmp(">=", vr("telnyx_conversation_duration_secs"), num(seconds)) },
    assistantId,
  );
}

// ---- node ids ----

export const N = {
  notice: "n_notice",
  intent: "n_intent",
  faq: "n_faq",
  verify: "n_verify",
  verify_other: "n_verify_other",
  service: "n_service",
  reschedule: "n_reschedule",
  resched_off: "n_resched_off",
  locked: "n_locked",
  goodbye: "n_goodbye",
  hangup: "n_hangup",
} as const;

export const START_NODE_ID = N.notice;

// The goodbye line is shared by both assistants' goodbye speak nodes: one
// source, and the chat-test's early-goodbye rule looks for exactly this text.
export const GOODBYE_TEXT = "Thank you for calling Merlion Parcel. Goodbye.";

// Seconds after which any still-open step funnels the call to escalation.
// The call itself is cut off by telephony time_limit_secs (900 s).
export const ESCALATE_AFTER_SECS = 600;

// ---- the graph ----

// Spec 22: the goodbye edges are explicit. On chat Telnyx judges LLM edges
// in a separate call after each reply, so the old "has nothing further"
// wording fired as soon as the task was done — the assistant asked "anything
// else?" and, with no caller message in between, said goodbye itself.
// Shared by the main assistant's goodbye edges and the care assistant's own
// "done" edge: in both flows only the caller's own farewell counts.
const IS_DONE_PROMPT =
  "Take this transition only when the caller's own most recent message says goodbye, declines more help, or says they are finished. " +
  "A completed booking or ticket is not enough. Never take this transition when the assistant has just asked something the caller has not answered.";

export function buildNodes(hangupSharedToolId: string): FlowNode[] {
  return [
    speak(
      N.notice,
      "Opening notice",
      "Welcome to Merlion Parcel. This call is recorded for service quality. This is a demonstration service using made-up parcels.",
    ),
    prompt(
      N.intent,
      "Greet and find intent",
      "This call just started, so greet the caller and find out what they need today. " +
        "The recorded first name is {{first_name}} and caller_known is {{caller_known}}; " +
        "greet them by first name only when caller_known says yes, otherwise use a plain greeting with no name. " +
        "Ask one short question about what they need, then let them speak.",
    ),
    prompt(
      N.faq,
      "Answer FAQ",
      "Answer questions about Merlion Parcel's service using only these facts: " +
        companyFactsSentence() +
        ". Answer briefly in plain words, then ask if there is anything else.",
    ),
    prompt(
      N.verify,
      "Verify caller",
      "In this step the caller verifies who they are for one parcel. You need two things: " +
        "the parcel's tracking number, which starts with M P followed by four digits, and the parcel's six-digit delivery postcode. " +
        "Collect them one at a time if needed and read each back digit by digit to confirm. " +
        "The open-parcel slot from our records is: {{open_tracking_number}}. If it is not empty, " +
        "first ask whether this call is about that parcel; if the caller says yes, you still need the postcode before verifying. " +
        "When you have both details, call verify_caller with the tracking number and postcode exactly as the caller gave them, " +
        "and tell the caller what the tool returned. Only say the caller is verified when verify_caller returned verified yes " +
        "for that tracking number.",
    ),
    prompt(
      N.verify_other,
      "Verify another parcel",
      "The caller is asking about a parcel they have not discussed yet in this call. " +
        "A verification done earlier in this call was for a different parcel and never carries over to this one. " +
        "Collect the new tracking number, M P followed by four digits, and its six-digit delivery postcode, " +
        "read both back digit by digit to confirm, then call verify_caller for the new parcel. " +
        "Tell the caller what the tool returned, and only treat the caller as verified for this parcel when " +
        "verify_caller returned verified yes for it.",
    ),
    prompt(
      N.service,
      "Parcel status",
      "The caller is verified for the parcel they asked about. Call get_parcel_status with that parcel's tracking number, " +
        "then tell the caller what it returned in plain words, including the scheduled delivery window if there is one, " +
        "using the tool's say text naturally. Then ask what they would like to do next.",
    ),
    prompt(
      N.reschedule,
      "Reschedule delivery",
      "Help the caller pick a new delivery window for the verified parcel. Call list_delivery_slots with its tracking number " +
        "and offer the windows the tool returned, no others. Ask which window the caller wants. " +
        "If the caller asks about a different parcel, say you will need that parcel's tracking number and postcode. " +
        "When they choose one, call hold_slot with the tracking number and that slot's id, read the chosen window back " +
        "to the caller, and ask for an explicit yes: only a clear yes books it. After the caller says yes, " +
        "call confirm_reschedule with the tracking number and the slot id, and report exactly what the tool returned. " +
        "When a tool says rescheduling is unavailable, say so and offer to pass the caller to the care desk instead. " +
        "If any tool reports another problem, say what it said; never invent a booking. " +
        "If the caller then asks for a ticket, a complaint, a human or a callback, reply with only the one short sentence that says " +
        "you are passing them to the care desk, and nothing else: no question, no offer, no other option.",
    ),
    speak(
      N.resched_off,
      "Rescheduling off",
      `I'm sorry, rescheduling is temporarily unavailable. Please ring back during opening hours, ${COMPANY_FACTS.hours}.`,
    ),
    speak(
      N.locked,
      "Locked out",
      "For security, this parcel is locked for the next fifteen minutes. Please call back after the lock expires.",
    ),
    speak(N.goodbye, "Goodbye", GOODBYE_TEXT),
    toolStep(N.hangup, "End call", hangupSharedToolId),
  ];
}

export function buildEdges(careAssistantId: string): FlowEdge[] {
  // Spec 29: judge the hand-over on the caller's own most recent message,
  // whatever the assistant replied — the live failure was the main assistant
  // announcing the hand-over and then asking its own question ("Would you
  // still like to choose one of the delivery windows?"), which kept the
  // post-reply edge judgement false on chat and made the caller ask twice.
  // Asking for a ticket instead of a booking counts, so a mid-reschedule
  // pivot hands over on the same turn.
  // Spec 35: on chat every LLM edge is judged and the first true one in
  // declaration order wins, so each step's care edge is declared before that
  // step's other LLM edges — "raise a ticket, I need a delivery next week"
  // also satisfies "wants to move the parcel", which used to be listed
  // first. Expression edges stay first and default edges last.
  const isHuman =
    "The caller's own most recent message asks for a ticket, a complaint, a callback, or a human — " +
    "a person, an agent, a colleague or a supervisor. Judge that message by itself, whatever the assistant " +
    "said or asked in its own latest reply: a question from the assistant does not stop this transition. " +
    "Asking for a ticket instead of continuing a booking counts, even while a delivery window is being chosen. " +
    "Select this in the same reply that tells the caller they are being passed to the care desk: saying it " +
    "without selecting this leaves the caller stranded.";
  return [
    // -- notice (speak): default advance --
    defaultEdge("e_notice_intent", N.notice, N.intent),

    // -- intent --
    // Spec 23: the model can call verify_caller while the graph is still in
    // intent (MCP tools are available in every node), and Telnyx evaluates
    // expression edges right after a tool result, before the next model
    // reply — so the stored `verified` value must be able to leave intent
    // too, or a verified call would keep talking from intent. Safe: a
    // conversation starts with `verified` = no and no edge returns to
    // intent, so these can only fire on this call's own verify result.
    varEqEdge("e_intent_service_expr", N.intent, "verified", "yes", N.service),
    varEqEdge("e_intent_locked_expr", N.intent, "verified", "locked", N.locked),
    careTimeoutEdge("e_intent_care_timeout", N.intent, ESCALATE_AFTER_SECS, careAssistantId),
    assistantEdge("e_intent_care", N.intent, { type: "llm", prompt: isHuman }, careAssistantId),
    llmEdge(
      "e_intent_faq",
      N.intent,
      "The caller has a general question about Merlion Parcel, such as opening hours, delivery windows, or reschedule rules.",
      N.faq,
    ),
    llmEdge(
      "e_intent_verify",
      N.intent,
      "The caller wants to ask about a specific parcel and has, or will give, its tracking number.",
      N.verify,
    ),
    llmEdge("e_intent_goodbye", N.intent, IS_DONE_PROMPT, N.goodbye),

    // -- faq --
    careTimeoutEdge("e_faq_care_timeout", N.faq, ESCALATE_AFTER_SECS, careAssistantId),
    assistantEdge("e_faq_care", N.faq, { type: "llm", prompt: isHuman }, careAssistantId),
    llmEdge(
      "e_faq_verify_other",
      N.faq,
      "The caller now wants to ask about a specific parcel, this one or another.",
      N.verify_other,
    ),
    llmEdge("e_faq_goodbye", N.faq, IS_DONE_PROMPT, N.goodbye),

    // -- verify (first parcel; deterministic edges are safe here: a
    //    conversation starts with `verified` = no, no edge returns to intent,
    //    and `verified` only becomes yes or locked when verify_caller returns
    //    it for a parcel. Spec 23: the same two expression edges also leave
    //    intent, for the call that verifies before the graph has left intent) --
    varEqEdge("e_verify_service_expr", N.verify, "verified", "yes", N.service),
    varEqEdge("e_verify_locked_expr", N.verify, "verified", "locked", N.locked),
    careTimeoutEdge("e_verify_care_timeout", N.verify, ESCALATE_AFTER_SECS, careAssistantId),
    assistantEdge("e_verify_care", N.verify, { type: "llm", prompt: isHuman }, careAssistantId),
    // Chat-path LLM edges (stored variables are voice-only). Spec 14: the
    // condition names the literal value inside the most recent verify_caller
    // result and excludes everything else — the model once took a locked
    // edge after a result that was not a lock.
    llmEdge(
      "e_verify_service_llm",
      N.verify,
      "Take this transition only when the most recent verify_caller tool result contains exactly \"verified\":\"yes\" " +
        "for the tracking number the caller gave. Never take it when that most recent result says \"verified\":\"no\" " +
        "or \"verified\":\"locked\", reports an error, has not arrived, or says anything else.",
      N.service,
    ),
    llmEdge(
      "e_verify_locked_llm",
      N.verify,
      "Take this transition only when the most recent verify_caller tool result contains exactly \"verified\":\"locked\". " +
        "Never take it when that most recent result says \"verified\":\"no\" or \"verified\":\"yes\", reports an error, " +
        "has not arrived, or says anything else.",
      N.locked,
    ),
    // Spec 38: the two verification steps could not reach n_goodbye, so a
    // caller who declined after a failed verification never ended the call.
    // Same position as the goodbye edge of every other step: last among the
    // step's LLM edges.
    llmEdge("e_verify_goodbye", N.verify, IS_DONE_PROMPT, N.goodbye),

    // -- verify_other (a later, different parcel: LLM edges only, because
    //    `verified` is still yes from the first parcel and an expression edge
    //    would jump to service before this parcel is checked) --
    careTimeoutEdge("e_verify_other_care_timeout", N.verify_other, ESCALATE_AFTER_SECS, careAssistantId),
    assistantEdge("e_verify_other_care", N.verify_other, { type: "llm", prompt: isHuman }, careAssistantId),
    llmEdge(
      "e_verify_other_service",
      N.verify_other,
      "Take this transition only when the most recent verify_caller tool result contains exactly \"verified\":\"yes\" " +
        "for the new tracking number. Never take it when that most recent result says \"verified\":\"no\" " +
        "or \"verified\":\"locked\", reports an error, has not arrived, or says anything else.",
      N.service,
    ),
    llmEdge(
      "e_verify_other_locked",
      N.verify_other,
      "Take this transition only when the most recent verify_caller tool result contains exactly \"verified\":\"locked\". " +
        "Never take it when that most recent result says \"verified\":\"no\" or \"verified\":\"yes\", reports an error, " +
        "has not arrived, or says anything else.",
      N.locked,
    ),
    llmEdge("e_verify_other_goodbye", N.verify_other, IS_DONE_PROMPT, N.goodbye),

    // -- service --
    careTimeoutEdge("e_service_care_timeout", N.service, ESCALATE_AFTER_SECS, careAssistantId),
    assistantEdge("e_service_care", N.service, { type: "llm", prompt: isHuman }, careAssistantId),
    llmEdge(
      "e_service_reschedule",
      N.service,
      "The caller wants to move the parcel to a different delivery window.",
      N.reschedule,
    ),
    llmEdge(
      "e_service_faq",
      N.service,
      "The caller asks a general question about Merlion Parcel, like opening hours or delivery windows.",
      N.faq,
    ),
    llmEdge(
      "e_service_verify_other",
      N.service,
      "The caller wants to ask about a different parcel (another tracking number).",
      N.verify_other,
    ),
    llmEdge("e_service_goodbye", N.service, IS_DONE_PROMPT, N.goodbye),

    // -- reschedule --
    varEqEdge("e_resched_off_expr", N.reschedule, "reschedule_enabled", "no", N.resched_off),
    careTimeoutEdge("e_reschedule_care_timeout", N.reschedule, ESCALATE_AFTER_SECS, careAssistantId),
    assistantEdge("e_reschedule_care", N.reschedule, { type: "llm", prompt: isHuman }, careAssistantId),
    // Spec 37: mid-reschedule the caller can switch to a different parcel.
    // Declared before e_reschedule_service so "wants a different parcel"
    // wins over "wants to go back to this parcel's status" when both could
    // be read as true (same condition text as e_service_verify_other).
    llmEdge(
      "e_reschedule_verify_other",
      N.reschedule,
      "The caller wants to ask about a different parcel (another tracking number).",
      N.verify_other,
    ),
    llmEdge(
      "e_reschedule_service",
      N.reschedule,
      "The booking is finished or the caller wants to go back to this parcel's current status.",
      N.service,
    ),
    llmEdge("e_reschedule_goodbye", N.reschedule, IS_DONE_PROMPT, N.goodbye),

    // -- speak nodes: default advance --
    assistantEdge("e_resched_off_care", N.resched_off, { type: "default" }, careAssistantId),
    assistantEdge("e_locked_care", N.locked, { type: "default" }, careAssistantId),
    defaultEdge("e_goodbye_hangup", N.goodbye, N.hangup),
  ];
}

export function buildConversationFlow(
  hangupSharedToolId: string,
  careAssistantId: string,
): ConversationFlow {
  return {
    start_node_id: START_NODE_ID,
    nodes: buildNodes(hangupSharedToolId),
    edges: buildEdges(careAssistantId),
  };
}

// ---- the care assistant's own flow (spec 27) ----

// The conversation arrives already in progress (the main assistant's edges
// hand it over), so the flow has no greeting: one prompt node carries the
// whole care-desk job, then the shared goodbye and hangup close the call.
export const CARE_NODES = {
  care: "c_care",
  goodbye: "c_goodbye",
  hangup: "c_hangup",
} as const;

export const CARE_START_NODE_ID = CARE_NODES.care;

export function buildCareNodes(hangupSharedToolId: string): FlowNode[] {
  return [
    prompt(
      CARE_NODES.care,
      "Care desk",
      "The caller has been passed to you from the main assistant, and the conversation so far is already here: " +
        "do not greet again, and do not re-ask something that was already said or answered. " +
        "If the one-line problem is not already clear from the conversation, ask one short question for it; one question at a time. " +
        "Once the caller has described a problem, your very next action is create_escalation_ticket with a short reason and the one-line problem, before any question or lookup. " +
        "A ticket has no tracking number, so do not ask for one. " +
        "Then tell the caller what the tool returned: the ticket number, read digit by digit if it contains digits, " +
        "and only then say a colleague will follow up. " +
        "If the tool fails or says tickets are unavailable, do not promise anything: say plainly that no ticket was made " +
        `and ask the caller to ring back during opening hours, ${COMPANY_FACTS.hours}. Never invent a ticket number. ` +
        "When the caller has nothing further, finish politely.",
    ),
    speak(CARE_NODES.goodbye, "Care goodbye", GOODBYE_TEXT),
    toolStep(CARE_NODES.hangup, "End call", hangupSharedToolId),
  ];
}

export function buildCareEdges(): FlowEdge[] {
  return [
    llmEdge("e_care_done", CARE_NODES.care, IS_DONE_PROMPT, CARE_NODES.goodbye),
    defaultEdge("e_care_goodbye_hangup", CARE_NODES.goodbye, CARE_NODES.hangup),
  ];
}

export function buildCareFlow(hangupSharedToolId: string): ConversationFlow {
  return {
    start_node_id: CARE_START_NODE_ID,
    nodes: buildCareNodes(hangupSharedToolId),
    edges: buildCareEdges(),
  };
}

// Variables the flow is allowed to mention in mustache templates or compare
// in expressions: the webhook's defaults (dynamic variables) plus the
// reserved telnyx_ system namespace.
export function isKnownVariable(name: string, defaults: ReadonlySet<string>): boolean {
  return name.startsWith("telnyx_") || defaults.has(name);
}
