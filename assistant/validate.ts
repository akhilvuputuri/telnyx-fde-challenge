// Offline workflow checks, run before every deploy (and on its own).
//
// It inspects the exact conversation_flow objects that will be sent to the
// API (the main assistant's and the care assistant's), with no network
// access, and exits 1 if any rule fails:
//   1. unique ids (nodes among themselves, edges among themselves, and no
//      id shared between the two namespaces)
//   2. start_node_id references a real node
//   3. every edge leaves an existing node and targets an existing node, or
//      names another assistant it hands the conversation to (spec 27): the
//      target must carry an assistant_id and a voice_mode of unified or
//      distinct
//   4. every node is reachable from the start node (assistant targets end
//      the walk — the hand-over leaves this graph)
//   5. speak nodes have exactly one outgoing default edge (extras, if any,
//      must be llm)
//   6. tool nodes either have no outgoing edges (terminal, e.g. hangup) or
//      exactly one default edge among their outgoing edges
//   7. prompt nodes have no default edges
//   8. prompt nodes carry explicit instructions_mode and tools_mode
//   9. expression comparisons reference known variables only (assistant
//      defaults or the reserved telnyx_ namespace), and mustache
//      placeholders in node text do too
//  10. extra_meta key names must not be reserved (progressToken or the
//      telnyx_* prefix; the live API rejects saving them with a 400) and
//      extra_meta must be set at all — the conversation id reaches the
//      backend through it
//  11. the two allowed_tools lists together cover all six tools with no
//      unknown name and no duplicate (spec 27)
//  12. edge declaration order per source node: expression edges first, then
//      LLM edges (a hand-over edge before every other LLM edge of that
//      node), then default edges last (spec 35). On chat every LLM edge is
//      judged and the first true one in declaration order wins, so a
//      later-declared sibling edge steals the transition from the hand-over.
//  13. every prompt node of the main graph has its exits (spec 38): an LLM
//      edge to the care assistant, an LLM edge to n_goodbye, and a way to
//      reach verification of a parcel — an edge to n_verify or
//      n_verify_other, unless the node is one of those two.

import { pathToFileURL } from "node:url";
import {
  buildCareFlow,
  buildConversationFlow,
  type ConversationFlow,
  type FlowEdge,
  type FlowNode,
  type PromptNode,
  N,
  isKnownVariable,
} from "./workflow.ts";
import {
  ALL_TOOL_NAMES,
  CARE_ASSISTANT_ID_PLACEHOLDER,
  CARE_ALLOWED_TOOLS,
  HANGUP_TOOL_ID_PLACEHOLDER,
  MAIN_ALLOWED_TOOLS,
  SAFE_DEFAULT_VARIABLES,
  mcpServerPayload,
} from "./config.ts";

// Pull every {{placeholder}} out of a piece of node text.
function placeholdersOf(text: string): string[] {
  const out: string[] = [];
  const rx = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(text)) !== null) {
    out.push(m[1]!);
  }
  return out;
}

// Walk an expression AST and collect variable names.
function variablesOf(expr: unknown, acc: string[]): void {
  if (expr === null || typeof expr !== "object") return;
  const rec = expr as Record<string, unknown>;
  if (rec["type"] === "variable" && typeof rec["name"] === "string") {
    acc.push(rec["name"]);
  }
  if (rec["left"] !== undefined) variablesOf(rec["left"], acc);
  if (rec["right"] !== undefined) variablesOf(rec["right"], acc);
}

// Text fields that may contain mustache placeholders.
function textOf(node: FlowNode): string[] {
  if (node.type === "speak") return [node.message];
  if (node.type === "prompt") return [node.instructions];
  return [];
}

export function validateConversationFlow(flow: ConversationFlow): string[] {
  const errors: string[] = [];
  const nodes = flow.nodes;
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();

  if (typeof flow.start_node_id !== "string" || flow.start_node_id === "") {
    errors.push("start_node_id must be a non-empty string");
  }

  for (const node of nodes) {
    if (nodeIds.has(node.id)) errors.push(`duplicate node id: ${node.id}`);
    nodeIds.add(node.id);
  }

  if (typeof flow.start_node_id === "string" && !nodeIds.has(flow.start_node_id)) {
    errors.push(`start_node_id ${flow.start_node_id} is not a node`);
  }

  const outgoing = new Map<string, FlowEdge[]>();
  for (const node of nodes) outgoing.set(node.id, []);

  for (const e of flow.edges) {
    if (edgeIds.has(e.id)) errors.push(`duplicate edge id: ${e.id}`);
    edgeIds.add(e.id);
    if (nodeIds.has(e.id)) errors.push(`edge id ${e.id} collides with a node id`);
    if (!nodeIds.has(e.start_node_id)) {
      errors.push(`edge ${e.id}: start node ${e.start_node_id} does not exist`);
      continue;
    }
    // A target is either a node of this flow, or another assistant whose
    // conversation takes over (spec 27).
    const target = e.target as {
      type?: string;
      node_id?: unknown;
      assistant_id?: unknown;
      voice_mode?: unknown;
    };
    if (target.type === "node") {
      if (
        typeof target.node_id !== "string" ||
        !nodeIds.has(target.node_id)
      ) {
        errors.push(`edge ${e.id}: target node ${String(target.node_id)} does not exist`);
        continue;
      }
    } else if (target.type === "assistant") {
      if (typeof target.assistant_id !== "string" || (target.assistant_id as string).trim() === "") {
        errors.push(`edge ${e.id}: assistant target must name an assistant_id`);
      }
      if (target.voice_mode !== "unified" && target.voice_mode !== "distinct") {
        errors.push(`edge ${e.id}: assistant target voice_mode must be "unified" or "distinct"`);
      }
    } else {
      errors.push(`edge ${e.id}: unknown target type ${String(target.type)}`);
    }
    // All outgoing edges (node- or assistant-targeted) count for the
    // per-type rules below; only node targets advance the walk.
    (outgoing.get(e.start_node_id) as FlowEdge[]).push(e);
  }

  // Reachability from the start node. Assistant targets leave this graph, so
  // they end the walk (the care assistant is reachable through them by
  // construction: the ids are checked when the care flow itself validates).
  if (typeof flow.start_node_id === "string" && nodeIds.has(flow.start_node_id)) {
    const seen = new Set<string>([flow.start_node_id]);
    const queue: string[] = [flow.start_node_id];
    while (queue.length > 0) {
      const id = queue.pop() as string;
      for (const e of outgoing.get(id) as FlowEdge[]) {
        const target = e.target as { type?: string; node_id?: string };
        if (target.type !== "node") continue;
        const to = target.node_id as string;
        if (!seen.has(to)) {
          seen.add(to);
          queue.push(to);
        }
      }
    }
    for (const id of [...nodeIds].sort()) {
      if (!seen.has(id)) errors.push(`node ${id} is not reachable from ${flow.start_node_id}`);
    }
  }

  // Per-type outgoing-edge rules.
  for (const node of nodes) {
    const outs = outgoing.get(node.id) as FlowEdge[];
    const defaults = outs.filter((e) => e.condition.type === "default");
    if (node.type === "speak") {
      for (const e of outs) {
        if (e.condition.type !== "default" && e.condition.type !== "llm") {
          errors.push(`speak node ${node.id}: extra edge ${e.id} must be llm, not expression`);
        }
      }
      if (defaults.length !== 1) {
        errors.push(
          `speak node ${node.id} must have exactly one default edge, has ${defaults.length}`,
        );
      }
      if (typeof node.message !== "string" || node.message.trim() === "") {
        errors.push(`speak node ${node.id}: message must be non-empty`);
      }
    } else if (node.type === "tool") {
      if (outs.length > 0 && defaults.length !== 1) {
        errors.push(
          `tool node ${node.id} with outgoing edges must have exactly one default edge, has ${defaults.length}`,
        );
      }
    } else {
      const p = node as PromptNode;
      if (defaults.length > 0) {
        errors.push(
          `prompt node ${node.id} must have no default edge (${defaults.map((e) => e.id).join(", ")})`,
        );
      }
      if (p.instructions_mode !== "append") {
        errors.push(`prompt node ${node.id}: instructions_mode must be explicit "append"`);
      }
      if (p.tools_mode !== "append") {
        errors.push(`prompt node ${node.id}: tools_mode must be explicit "append"`);
      }
      if (typeof p.instructions !== "string" || p.instructions.trim() === "") {
        errors.push(`prompt node ${node.id}: instructions must be non-empty`);
      }
    }
  }

  // Variable hygiene: expressions and mustache placeholders must name known
  // variables (assistant defaults or reserved telnyx_ system variables).
  const allowed = new Set(Object.keys(SAFE_DEFAULT_VARIABLES));
  for (const e of flow.edges) {
    if (e.condition.type === "expression") {
      const vars: string[] = [];
      variablesOf(e.condition.expression, vars);
      for (const v of vars) {
        if (!isKnownVariable(v, allowed)) {
          errors.push(`edge ${e.id}: unknown variable "${v}" in expression`);
        }
      }
    }
  }
  for (const node of nodes) {
    for (const text of textOf(node)) {
      for (const ph of placeholdersOf(text)) {
        if (!isKnownVariable(ph, allowed)) {
          errors.push(`node ${node.id}: unknown template variable "{{${ph}}}"`);
        }
      }
    }
  }

  return errors;
}

// Spec 35: on chat every LLM edge is judged and the first true one in
// declaration order wins (workflow docs, "LLM conditions"), so the order the
// edges are declared in decides who wins a tie. The rule below enforces, per
// source node in declaration order: expression edges before all LLM edges, a
// hand-over LLM edge (target: another assistant) before every other LLM edge
// of that node, and default edges last. The live failure was the hand-over a
// turn late: "raise a ticket, I need a delivery next week" also satisfies
// "wants to move the parcel", which was declared first — the rule names the
// edge that would have won the tie.
export function validateEdgeOrder(flow: ConversationFlow): string[] {
  const errors: string[] = [];
  const outgoing = new Map<string, FlowEdge[]>();
  for (const node of flow.nodes) outgoing.set(node.id, []);
  for (const e of flow.edges) (outgoing.get(e.start_node_id) as FlowEdge[]).push(e);
  for (const node of flow.nodes) {
    const outs = outgoing.get(node.id) as FlowEdge[];
    const hasCareLlmEdge = outs.some(
      (e) => e.condition.type === "llm" && (e.target as { type: string }).type === "assistant",
    );
    let sawLlm = false;
    let sawDefault = false;
    for (const e of outs) {
      if (e.condition.type === "expression") {
        if (sawLlm || sawDefault) {
          errors.push(`edge ${e.id}: expression edges must be declared before LLM and default edges`);
        }
      } else if (e.condition.type === "llm") {
        if (sawDefault) {
          errors.push(`edge ${e.id}: LLM edges must be declared before default edges`);
        }
        if (!sawLlm && hasCareLlmEdge && (e.target as { type: string }).type !== "assistant") {
          errors.push(`edge ${e.id}: the care-desk LLM edge must be declared before every other LLM edge`);
        }
        sawLlm = true;
      } else {
        sawDefault = true;
      }
    }
  }
  return errors;
}

// Spec 38: every prompt node of the main graph must have its three exits,
// so the next step cannot be added without a way out. The gap was found by
// reading buildEdges(): n_verify and n_verify_other had no edge to
// n_goodbye, so a caller who declined after a failed verification heard a
// goodbye but the call never reached it. The care edge's declaration order
// is enforced by validateEdgeOrder above, which stays; this rule enforces
// that each exit exists. The rule names the node and the missing exit.
export function validatePromptExits(flow: ConversationFlow): string[] {
  const errors: string[] = [];
  // The rule is for the main graph: its nodes are named n_*.
  if (!flow.nodes.some((n) => n.id === N.goodbye)) return errors;
  const outgoing = new Map<string, FlowEdge[]>();
  for (const node of flow.nodes) outgoing.set(node.id, []);
  for (const e of flow.edges) (outgoing.get(e.start_node_id) as FlowEdge[]).push(e);
  for (const node of flow.nodes) {
    if (node.type !== "prompt") continue;
    const outs = outgoing.get(node.id) as FlowEdge[];
    const toNode = (e: FlowEdge): string | null =>
      e.target.type === "node" ? e.target.node_id : null;
    if (!outs.some((e) => e.condition.type === "llm" && e.target.type === "assistant")) {
      errors.push(`prompt node ${node.id}: no LLM edge to the care assistant`);
    }
    if (!outs.some((e) => e.condition.type === "llm" && toNode(e) === N.goodbye)) {
      errors.push(`prompt node ${node.id}: no LLM edge to ${N.goodbye}`);
    }
    if (node.id !== N.verify && node.id !== N.verify_other) {
      const reachesVerification = outs.some(
        (e) => toNode(e) === N.verify || toNode(e) === N.verify_other,
      );
      if (!reachesVerification) {
        errors.push(
          `prompt node ${node.id}: no edge to ${N.verify} or ${N.verify_other}`,
        );
      }
    }
  }
  return errors;
}

// Spec 15: the live API rejects saving an MCP-server extra_meta key that is
// reserved — the observed failure was
// `400 extra_meta key 'telnyx_conversation_id' is reserved and cannot be set.
// Reserved keys: telnyx_conversation_id, progressToken, and the telnyx_*
// prefix.` Our keys are therefore hotline_*-named; this rule keeps it that
// way. extra_meta must also exist, because on chat it is the only way the
// conversation id reaches the backend.
export function validateExtraMetaKeys(
  extraMeta: Record<string, unknown> | undefined,
): string[] {
  if (extraMeta === undefined || Object.keys(extraMeta).length === 0) {
    return [
      "extra_meta must be set: the conversation id reaches the backend through it",
    ];
  }
  const errors: string[] = [];
  for (const key of Object.keys(extraMeta)) {
    if (key === "progressToken" || key.startsWith("telnyx_")) {
      errors.push(
        `extra_meta key "${key}" is reserved (progressToken and the telnyx_* prefix) and cannot be set`,
      );
    }
  }
  return errors;
}

// Spec 27: every allowed_tools entry must name one of the six known tools,
// lists must not repeat a name, and the two lists together must cover all six
// tools — a tool no assistant is allowed to call would be unreachable, and a
// misspelled name would silently restrict the wrong set.
export function validateToolScoping(
  main: readonly string[],
  care: readonly string[],
): string[] {
  const errors: string[] = [];
  const known = new Set<string>(ALL_TOOL_NAMES);
  const check = (list: readonly string[], label: string): void => {
    const seen = new Set<string>();
    for (const name of list) {
      if (!known.has(name)) errors.push(`${label}: unknown tool name "${name}"`);
      if (seen.has(name)) errors.push(`${label}: tool name "${name}" is listed twice`);
      seen.add(name);
    }
    if (seen.size === 0) errors.push(`${label}: must not be empty`);
  };
  check(main, "main assistant allowed_tools");
  check(care, "care assistant allowed_tools");
  const covered = new Set<string>([...main, ...care]);
  for (const name of ALL_TOOL_NAMES) {
    if (!covered.has(name)) {
      errors.push(`no assistant is allowed to call "${name}"`);
    }
  }
  return errors;
}

function main(): void {
  const mainFlow = buildConversationFlow(HANGUP_TOOL_ID_PLACEHOLDER, CARE_ASSISTANT_ID_PLACEHOLDER);
  const careFlow = buildCareFlow(HANGUP_TOOL_ID_PLACEHOLDER);
  const problems = [
    ...validateConversationFlow(mainFlow),
    ...validateConversationFlow(careFlow),
    ...validateEdgeOrder(mainFlow),
    ...validateEdgeOrder(careFlow),
    ...validatePromptExits(mainFlow),
    ...validateExtraMetaKeys(mcpServerPayload().extra_meta),
    ...validateToolScoping(MAIN_ALLOWED_TOOLS, CARE_ALLOWED_TOOLS),
  ];
  if (problems.length > 0) {
    for (const p of problems) console.error(`workflow invalid: ${p}`);
    process.exit(1);
  }
  console.log(
    `workflow ok: main ${mainFlow.nodes.length} nodes / ${mainFlow.edges.length} edges` +
      ` (start ${mainFlow.start_node_id}), care ${careFlow.nodes.length} nodes /` +
      ` ${careFlow.edges.length} edges (start ${careFlow.start_node_id})` +
      `, ${ALL_TOOL_NAMES.length} tools scoped across two assistants`,
  );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
