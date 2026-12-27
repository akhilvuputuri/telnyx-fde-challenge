// Idempotent deploy of the Merlion Parcel hotline: integration secret, MCP
// server, shared hangup tool, care assistant, main assistant.
//
// Finds each resource by its exact name and updates it in place, so running
// this twice never duplicates anything. The care assistant is saved before
// the main one, whose hand-over edges reference the care assistant by id.
// Prints resource ids only; the secret's value is never printed or logged.
// --dry-run prints the payloads without calling the API (the secret value is
// redacted there too).
//
// Requires TELNYX_API_KEY for a real deploy and MCP_TOKEN when the
// integration secret does not exist yet. validate.ts rules run first,
// always, even for --dry-run.
//
// API shape handling (observed on the live API): list endpoints return
// `{data: [...], meta}`; single-object responses may arrive wrapped in a
// `data` envelope or bare, so both are accepted. Any id a response must
// supply is verified to be present before it is used. A failed or malformed
// list page aborts the deploy (a short read must never look like "nothing
// exists" and spawn a duplicate), and two resources sharing an exact name
// abort with both ids printed. Any 2xx on a write counts as success.
//
// Everything except main() is importable for tests: runDeploy takes an
// injectable fetch, and failures are thrown DeployErrors, not process.exit.

import { pathToFileURL } from "node:url";
import {
  ASSISTANT_NAME,
  CARE_ASSISTANT_ID_PLACEHOLDER,
  CARE_ASSISTANT_NAME,
  HANGUP_TOOL_NAME,
  MCP_SECRET_IDENTIFIER,
  MCP_SERVER_NAME,
  CARE_ALLOWED_TOOLS,
  MAIN_ALLOWED_TOOLS,
  assistantPayload,
  careAssistantPayload,
  hangupToolPayload,
  mcpServerPayload,
} from "./config.ts";
import { validateConversationFlow, validateExtraMetaKeys, validateToolScoping } from "./validate.ts";
import { buildCareFlow, buildConversationFlow } from "./workflow.ts";

const API_BASE = "https://api.telnyx.com/v2";

// Ids the API assigns during the real deploy; placeholders keep the dry-run
// payload shaped exactly like the real request bodies.
const HANGUP_TOOL_ID = "tool-<assigned-by-ai-tools-api>";
const MCP_SERVER_ID = "mcp-<assigned-by-mcp-servers-api>";
const CARE_ASSISTANT_ID = "assistant-<assigned-to-the-care-assistant>";
const ASSISTANT_ID = "assistant-<assigned-to-the-main-assistant>";

// ---- error type: failures are thrown, only main() turns them into exits ----

export class DeployError extends Error {
  readonly event: string;
  readonly fields: Record<string, unknown>;

  constructor(message: string, event: string, fields: Record<string, unknown> = {}) {
    super(message);
    this.name = "DeployError";
    this.event = event;
    this.fields = fields;
  }
}

// ---- injectable HTTP ---------------------------------------------------------

export interface FetchInitLike {
  method: string;
  headers: Record<string, string>;
  body?: string;
}
export interface FetchResponseLike {
  status: number;
  text(): Promise<string>;
}
export type FetchLike = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>;

export type LogLike = (level: "info" | "error", event: string, fields: Record<string, unknown>) => void;

interface ApiOut {
  status: number;
  body: Record<string, unknown> | null;
  text: string;
}

export type Row = Record<string, unknown>;

interface Ctx {
  fetchImpl: FetchLike;
  apiKey: string;
  log: LogLike;
}

async function telnyx(ctx: Ctx, method: string, path: string, body?: unknown): Promise<ApiOut> {
  const start = Date.now();
  const res = await ctx.fetchImpl(`${API_BASE}/${path.replace(/^\/+/, "")}`, {
    method,
    headers: {
      Authorization: `Bearer ${ctx.apiKey}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = text === "" ? null : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    parsed = null;
  }
  ctx.log("info", "api_call", {
    method,
    path: path.split("?")[0] as string,
    status: res.status,
    duration_ms: Date.now() - start,
  });
  return { status: res.status, body: parsed, text };
}

// Single-object responses may be wrapped in a `data` envelope or bare.
function dataOf(out: ApiOut): Record<string, unknown> {
  const body = out.body;
  if (body === null || typeof body !== "object") return {};
  const d = body["data"];
  if (d !== null && typeof d === "object" && !Array.isArray(d)) {
    return d as Record<string, unknown>;
  }
  return body as Record<string, unknown>;
}

function is2xx(status: number): boolean {
  return status >= 200 && status < 300;
}

// ---- failure helpers (all throw DeployError) --------------------------------

function writeFailed(kind: string, what: "create" | "update", out: ApiOut): never {
  throw new DeployError(`${kind} ${what} failed`, `${kind}_${what}_failed`, {
    status: out.status,
    body: out.text.slice(0, 600),
  });
}

// An id a response must supply is verified before anything uses it.
function requiredId(kind: string, out: ApiOut): string {
  const id = dataOf(out)["id"];
  if (typeof id !== "string" || id.trim() === "") {
    throw new DeployError(`${kind} response had no id`, `${kind}_no_id`, {
      status: out.status,
      body: out.text.slice(0, 400),
    });
  }
  return id.trim();
}

// An id from a listed row is verified before anything uses it.
function rowId(kind: string, row: Row): string {
  const id = row["id"];
  if (typeof id === "string" && id.trim() !== "") return id.trim();
  throw new DeployError(`${kind} listing had a row without a usable id`, `${kind}_no_id`, {
    name: String(row["name"] ?? row["identifier"] ?? row["display_name"] ?? "?"),
  });
}

// ---- list/read helpers -------------------------------------------------------

// Any non-200 or malformed page aborts the deploy: a short read must never
// look like "nothing exists" and lead to duplicate creation. Rows are
// de-duplicated by id so an endpoint that ignores paging cannot fake
// multiple same-name resources.
export async function listAll(ctx: Ctx, path: string): Promise<Row[]> {
  const rows: Row[] = [];
  const seenIds = new Set<string>();
  for (let pageNumber = 1; pageNumber <= 20; pageNumber++) {
    const sep = path.includes("?") ? "&" : "?";
    const out = await telnyx(ctx, "GET", `${path}${sep}page[size]=100&page[number]=${pageNumber}`);
    if (out.status !== 200) {
      throw new DeployError(`listing ${path} failed`, "list_failed", {
        path: path.split("?")[0] as string,
        status: out.status,
        body: out.text.slice(0, 400),
      });
    }
    const body = out.body;
    if (body === null || typeof body !== "object" || !Array.isArray(body["data"])) {
      throw new DeployError(`listing ${path} returned a malformed page`, "list_malformed", {
        path: path.split("?")[0] as string,
        status: out.status,
        body: out.text.slice(0, 400),
      });
    }
    let fresh = 0;
    for (const row of body["data"] as unknown[]) {
      if (row === null || typeof row !== "object" || Array.isArray(row)) continue;
      const record = row as Row;
      const id = typeof record["id"] === "string" ? record["id"] : null;
      if (id !== null) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      rows.push(record);
      fresh += 1;
    }
    const meta = body["meta"];
    const totalPages =
      meta !== null && typeof meta === "object" && !Array.isArray(meta)
        ? ((meta as Row)["total_pages"] as unknown)
        : null;
    if (
      (body["data"] as unknown[]).length === 0 ||
      fresh === 0 ||
      (typeof totalPages === "number" && pageNumber >= totalPages)
    ) {
      return rows;
    }
  }
  return rows;
}

// Find by exact name; zero matches means absent, more than one is ambiguous
// and aborts with every found id printed.
export function findOne(rows: Row[], key: string, value: string, resource: string): Row | null {
  const matches = rows.filter((r) => r[key] === value);
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new DeployError(`more than one ${resource} is named ${value}`, "resource_ambiguous", {
      resource,
      name: value,
      ids: matches.map((r) => (typeof r["id"] === "string" ? r["id"] : "<missing-id>")),
    });
  }
  return matches[0]!;
}

// ---- resource steps ----------------------------------------------------------

export interface SecretOutcome {
  identifier: string;
  id: string; // integration secrets never reveal values; this is the row id
  action: "reused" | "created";
}

async function ensureSecret(ctx: Ctx, mcpToken: string | undefined): Promise<SecretOutcome> {
  const rows = await listAll(ctx, "integration_secrets");
  const found = findOne(rows, "identifier", MCP_SECRET_IDENTIFIER, "integration_secret");
  if (found !== null) {
    const id = rowId("integration_secret", found);
    // Strict write-only: an existing secret is reused as-is. The API has no
    // update for values, and deleting a live secret could break the MCP
    // link, so the deploy never rotates it at random.
    ctx.log("info", "secret_reused", { identifier: MCP_SECRET_IDENTIFIER, id, value_updatable: false });
    return { identifier: MCP_SECRET_IDENTIFIER, id, action: "reused" };
  }
  if (mcpToken === undefined || mcpToken.trim() === "") {
    throw new DeployError("MCP_TOKEN is required to create the integration secret", "env_missing", {
      env: "MCP_TOKEN",
      why: "creating the integration secret for the MCP server",
    });
  }
  const out = await telnyx(ctx, "POST", "integration_secrets", {
    identifier: MCP_SECRET_IDENTIFIER,
    type: "bearer",
    token: mcpToken.trim(),
  });
  if (!is2xx(out.status)) writeFailed("integration_secret", "create", out);
  const id = requiredId("integration_secret", out);
  ctx.log("info", "secret_created", { identifier: MCP_SECRET_IDENTIFIER, id });
  return { identifier: MCP_SECRET_IDENTIFIER, id, action: "created" };
}

async function upsertMcpServer(ctx: Ctx): Promise<{ id: string; action: "created" | "updated" }> {
  const rows = await listAll(ctx, "ai/mcp_servers");
  const found = findOne(rows, "name", MCP_SERVER_NAME, "mcp_server");
  const payload = mcpServerPayload();
  if (found !== null) {
    const id = rowId("mcp_server", found);
    const out = await telnyx(ctx, "PUT", `ai/mcp_servers/${id}`, payload);
    if (!is2xx(out.status)) writeFailed("mcp_server", "update", out);
    ctx.log("info", "mcp_server_updated", { id });
    return { id, action: "updated" };
  }
  const out = await telnyx(ctx, "POST", "ai/mcp_servers", payload);
  if (!is2xx(out.status)) writeFailed("mcp_server", "create", out);
  const id = requiredId("mcp_server", out);
  ctx.log("info", "mcp_server_created", { id });
  return { id, action: "created" };
}

async function upsertHangupTool(ctx: Ctx): Promise<{ id: string; action: "created" | "updated" }> {
  const rows = await listAll(ctx, "ai/tools");
  const found = findOne(rows, "display_name", HANGUP_TOOL_NAME, "shared tool");
  const payload = hangupToolPayload();
  if (found !== null) {
    const id = rowId("hangup_tool", found);
    const out = await telnyx(ctx, "PATCH", `ai/tools/${id}`, payload);
    if (!is2xx(out.status)) writeFailed("hangup_tool", "update", out);
    ctx.log("info", "hangup_tool_updated", { id });
    return { id, action: "updated" };
  }
  const out = await telnyx(ctx, "POST", "ai/tools", payload);
  if (!is2xx(out.status)) writeFailed("hangup_tool", "create", out);
  const id = requiredId("hangup_tool", out);
  ctx.log("info", "hangup_tool_created", { id });
  return { id, action: "created" };
}

async function upsertAssistant(
  ctx: Ctx,
  name: string,
  buildPayload: () => Record<string, unknown>,
): Promise<{ id: string; action: "created" | "updated" }> {
  const rows = await listAll(ctx, "ai/assistants");
  const found = findOne(rows, "name", name, "assistant");
  const payload = buildPayload();
  if (found !== null) {
    const id = rowId("assistant", found);
    const out = await telnyx(ctx, "POST", `ai/assistants/${id}`, payload);
    if (!is2xx(out.status)) writeFailed("assistant", "update", out);
    ctx.log("info", "assistant_updated", { id, name });
    return { id, action: "updated" };
  }
  const out = await telnyx(ctx, "POST", "ai/assistants", payload);
  if (!is2xx(out.status)) writeFailed("assistant", "create", out);
  const id = requiredId("assistant", out);
  ctx.log("info", "assistant_created", { id, name });
  return { id, action: "created" };
}

// ---- the whole deploy, runnable with any fetch (tests use a stub) ------------

export interface DeployOptions {
  fetchImpl: FetchLike;
  apiKey: string;
  mcpToken?: string;
  log?: LogLike;
}

export interface DeployIds {
  secretIdentifier: string;
  secretId: string;
  mcpServerId: string;
  hangupToolId: string;
  careAssistantId: string;
  assistantId: string;
  actions: {
    secret: "reused" | "created";
    mcpServer: "created" | "updated";
    hangupTool: "created" | "updated";
    careAssistant: "created" | "updated";
    assistant: "created" | "updated";
  };
}

export async function runDeploy(opts: DeployOptions): Promise<DeployIds> {
  const ctx: Ctx = {
    fetchImpl: opts.fetchImpl,
    apiKey: opts.apiKey,
    log: opts.log ?? defaultLog,
  };
  const secret = await ensureSecret(ctx, opts.mcpToken);
  const mcp = await upsertMcpServer(ctx);
  const hangup = await upsertHangupTool(ctx);
  // The care assistant is saved first: the main assistant's edges reference
  // it by id, so the care id must exist before the main payload is sent.
  const care = await upsertAssistant(ctx, CARE_ASSISTANT_NAME, () =>
    careAssistantPayload(hangup.id, mcp.id),
  );
  const main = await upsertAssistant(ctx, ASSISTANT_NAME, () =>
    assistantPayload(hangup.id, mcp.id, care.id),
  );
  return {
    secretIdentifier: secret.identifier,
    secretId: secret.id,
    mcpServerId: mcp.id,
    hangupToolId: hangup.id,
    careAssistantId: care.id,
    assistantId: main.id,
    actions: {
      secret: secret.action,
      mcpServer: mcp.action,
      hangupTool: hangup.action,
      careAssistant: care.action,
      assistant: main.action,
    },
  };
}

// ---- CLI -----------------------------------------------------------------------

function defaultLog(level: "info" | "error", event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields }));
}

function requireEnv(name: string, why: string): string {
  const v = process.env[name];
  if (v === undefined || v.trim() === "") {
    throw new DeployError(`${name} is required`, "env_missing", { env: name, why });
  }
  return v.trim();
}

async function main(): Promise<void> {
  const dryRun = process.argv.slice(2).includes("--dry-run");

  // 0. Offline validation of the exact graphs that will be shipped, dry run
  //    included: the placeholder ids do not affect any rule. The extra_meta
  //    keys are also checked here (the live API rejects reserved names with a
  //    400, so a deploy must never try to ship one), and the two allowed_tools
  //    lists together must cover all six tools with no unknown name.
  const careFlow = buildCareFlow(HANGUP_TOOL_ID);
  const mainFlow = buildConversationFlow(HANGUP_TOOL_ID, CARE_ASSISTANT_ID_PLACEHOLDER);
  const problems = [
    ...validateConversationFlow(mainFlow),
    ...validateConversationFlow(careFlow),
    ...validateExtraMetaKeys(mcpServerPayload().extra_meta),
    ...validateToolScoping(MAIN_ALLOWED_TOOLS, CARE_ALLOWED_TOOLS),
  ];
  if (problems.length > 0) {
    for (const p of problems) logValidationError(p);
    process.exit(1);
  }
  defaultLog("info", "validated", {
    main_nodes: mainFlow.nodes.length,
    main_edges: mainFlow.edges.length,
    care_nodes: careFlow.nodes.length,
    care_edges: careFlow.edges.length,
  });

  if (dryRun) {
    console.log(JSON.stringify(dryRunPayload(), null, 2));
    return;
  }

  try {
    const apiKey = requireEnv("TELNYX_API_KEY", "deploy calls the Telnyx API");
    const ids = await runDeploy({
      // The console sees a normal global fetch; only runDeploy needs its
      // narrower contract. A 30 s cap keeps a hung call from hanging the
      // deploy.
      fetchImpl: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }),
      apiKey,
      mcpToken: process.env.MCP_TOKEN,
      log: defaultLog,
    });
    defaultLog("info", "deploy_done", {
      care_assistant_id: ids.careAssistantId,
      assistant_id: ids.assistantId,
      mcp_server_id: ids.mcpServerId,
      hangup_tool_id: ids.hangupToolId,
      secret_identifier: ids.secretIdentifier,
      secret_id: ids.secretId,
    });
  } catch (err) {
    if (err instanceof DeployError) {
      defaultLog("error", err.event, err.fields);
      process.exit(1);
    }
    defaultLog("error", "unexpected_error", {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  }
}

function logValidationError(problem: string): void {
  defaultLog("error", "validate_failed", { problem });
}

// The dry-run output: the five payloads in deploy order (the care assistant
// before the main one, whose hand-over edges reference the care id shown
// here as a placeholder). Pure and exported for tests.
export function dryRunPayload(): Record<string, unknown> {
  return {
    note:
      "dry-run payloads; ids shown as <...> placeholders are assigned by the API during the real deploy",
    order: [
      "integration_secret",
      "mcp_server",
      "hangup_tool",
      "care_assistant",
      "assistant",
    ],
    integration_secret: {
      identifier: MCP_SECRET_IDENTIFIER,
      type: "bearer",
      token: "<redacted: read from MCP_TOKEN at deploy time>",
    },
    mcp_server: { id: MCP_SERVER_ID, ...mcpServerPayload() },
    hangup_tool: { id: HANGUP_TOOL_ID, ...hangupToolPayload() },
    care_assistant: {
      id: CARE_ASSISTANT_ID,
      ...careAssistantPayload(HANGUP_TOOL_ID, MCP_SERVER_ID),
    },
    assistant: {
      id: ASSISTANT_ID,
      ...assistantPayload(HANGUP_TOOL_ID, MCP_SERVER_ID, CARE_ASSISTANT_ID_PLACEHOLDER),
    },
  };
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) void main();
