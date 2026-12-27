// Stateless Streamable HTTP MCP endpoint (POST /mcp), JSON responses only
// (the SDK's web-standard transport with enableJsonResponse, sessionIdGenerator
// undefined — fetch-style project, no Express). One fresh low-level Server +
// transport per request, closed after the response is produced.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { ListToolsResult } from "@modelcontextprotocol/sdk/types.js";
import { callTool, listTools, TOOL_COUNT } from "./tools.ts";
import type { ToolArgs, ToolContext } from "./tools.ts";
import type { HotlineDeps } from "./deps.ts";
import type { TraceSpan } from "./actors/callSession.ts";
import { MetricsRecorder, classifyToolResult } from "./metrics.ts";
import { recordSpanCapped } from "./trace.ts";
import { usableMetaPair, usableValue, usableConversationId } from "./meta.ts";
import { logLine, errorMessage } from "./log.ts";

const GENERIC_FAILURE_SAY =
  "I'm sorry, I'm having a little trouble right now. Please try again in a moment.";

export function newToolContext(
  deps: HotlineDeps,
  requestId: string,
  conversationId: string | null,
  callControlId: string | null,
  endUserTarget: string | null,
  metrics: MetricsRecorder = new MetricsRecorder(),
): ToolContext {
  return {
    requestId,
    conversationId,
    callControlId,
    endUserTarget,
    deps,
    metrics,
    actorMs: 0,
    kvMs: 0,
    depSpans: [],
  };
}

export function makeMcpServer(ctx: ToolContext): Server {
  const server = new Server(
    { name: "parcel-hotline", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async (): Promise<ListToolsResult> => {
    return { tools: listTools() } as ListToolsResult;
  });

  server.setRequestHandler(
    CallToolRequestSchema,
    async (request): Promise<{ content: { type: "text"; text: string }[] }> => {
      const name = request.params.name;
      const args = (request.params.arguments ?? {}) as ToolArgs;
      const start = ctx.deps.now();
      const depBase = ctx.depSpans.length;
      let result;
      try {
        result = await callTool(ctx, name, args);
      } catch (err) {
        logLine("error", "tool_call", {
          request_id: ctx.requestId,
          conversation_id: ctx.conversationId,
          call_control_id: ctx.callControlId,
          tool: name,
          outcome: "exception",
          duration_ms: ctx.deps.now() - start,
          actor_ms: ctx.actorMs,
          kv_ms: ctx.kvMs,
          error: errorMessage(err),
        });
        result = { ok: false, reason: "internal_error", say: GENERIC_FAILURE_SAY };
      }
      logLine("info", "tool_call", {
        request_id: ctx.requestId,
        conversation_id: ctx.conversationId,
        call_control_id: ctx.callControlId,
        tool: name,
        outcome: result.ok ? "ok" : (result.reason ?? "refused"),
        duration_ms: ctx.deps.now() - start,
        actor_ms: ctx.actorMs,
        kv_ms: ctx.kvMs,
      });
      // The tool's own metric sample; classified per spec 16. The dep:kv /
      // dep:actor samples for this call sit in the same recorder.
      const outcome = classifyToolResult(result);
      ctx.metrics.add({
        name: `mcp:${name}`,
        ms: ctx.deps.now() - start,
        error: outcome.error,
        refused: outcome.refused,
      });
      // Spec 25 (as corrected by spec 28): one span per tools/call, with the
      // dependency timings the tool already measured. `outcome` is the kind
      // — ok | refused | error — from the existing classifyToolResult, so a
      // business refusal is never rendered as a failure; `reason` carries
      // the code. Recording never changes or fails the result, and adds at
      // most 250 ms — past that the write is dropped and logged as
      // trace_dropped.
      if (ctx.conversationId !== null) {
        const classified = classifyToolResult(result);
        const span: TraceSpan = {
          at: start,
          hop: "mcp",
          name,
          request_id: ctx.requestId,
          outcome: classified.error ? "error" : classified.refused ? "refused" : "ok",
          reason: result.ok ? null : (result.reason ?? "refused"),
          duration_ms: ctx.deps.now() - start,
          deps: ctx.depSpans.slice(depBase),
        };
        await recordSpanCapped(
          () => ctx.deps.session(ctx.conversationId as string),
          span,
          ctx.conversationId,
          ctx.requestId,
          ctx.deps.now,
        );
      }
      // One JSON text block: a short voice-friendly `say` plus fields.
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );

  return server;
}

// The health check for the MCP surface: a real JSON-RPC tools/list request
// through the actual SDK transport (handleMcpPost, in process), checking
// that all six tool names come back.
export async function mcpToolsListCheck(
  deps: HotlineDeps,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const req = new Request("https://parcel-hotline.internal/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body,
    });
    const res = await handleMcpPost(req, deps, { ok: true }, "health-mcp-tools-list");
    if (res.status !== 200) {
      return { ok: false, error: `tools/list answered HTTP ${res.status}` };
    }
    const payload = (await res.json()) as {
      result?: { tools?: { name?: string }[] };
      error?: { message?: string };
    };
    if (payload.error !== undefined) {
      return { ok: false, error: `tools/list error: ${payload.error.message ?? "unknown"}` };
    }
    const names = (payload.result?.tools ?? []).map((t) => t.name);
    const expected = listTools().map((t) => t.name);
    const missing = expected.filter((n) => !names.includes(n));
    if (names.length !== TOOL_COUNT || missing.length !== 0) {
      return {
        ok: false,
        error: `expected [${expected.join(",")}], got [${names.join(",")}]`,
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

interface RpcInfo {
  method: string | null;
  tool: string | null;
  conversationId: string | null;
  // Which of the two _meta names supplied the conversation id.
  conversationIdSource: "telnyx" | "hotline" | null;
  callControlId: string | null;
  endUserTarget: string | null;
}

// Every _meta value goes through the one reader in meta.ts, trying the
// platform's telnyx_* name first and ours (hotline_* — the telnyx_* names
// are reserved for the platform) second, exactly the same checks for both.
// An unfilled {{placeholder}}, a non-UUID conversation id or any other
// unusable value reads as absent instead of naming an actor.
function extractRpcInfo(body: unknown): RpcInfo[] {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  return messages
    .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
    .map((m) => {
      const rawParams = m["params"];
      const params =
        rawParams !== null && typeof rawParams === "object" && !Array.isArray(rawParams)
          ? (rawParams as Record<string, unknown>)
          : {};
      const tool =
        m["method"] === "tools/call" && typeof params["name"] === "string"
          ? (params["name"] as string)
          : null;
      const rawMeta = params["_meta"];
      const meta =
        rawMeta !== null && typeof rawMeta === "object" && !Array.isArray(rawMeta)
          ? (rawMeta as Record<string, unknown>)
          : {};
      const conversation = usableMetaPair(
        meta,
        "telnyx_conversation_id",
        "hotline_conversation_id",
        usableConversationId,
      );
      const callControl = usableMetaPair(
        meta,
        "telnyx_call_control_id",
        "hotline_call_control_id",
        usableValue,
      );
      const endUser = usableMetaPair(
        meta,
        "telnyx_end_user_target",
        "hotline_end_user_target",
        usableValue,
      );
      return {
        method: typeof m["method"] === "string" ? (m["method"] as string) : null,
        tool,
        conversationId: conversation.value,
        conversationIdSource: conversation.source,
        callControlId: callControl.value,
        endUserTarget: endUser.value,
      };
    });
}

// POST /mcp body: stateless per-request MCP with JSON responses. `metrics`
// (the request's recorder) collects the samples the HTTP layer flushes in
// its single post-response Metrics actor call.
export async function handleMcpPost(
  req: Request,
  deps: HotlineDeps,
  auth: { ok: true } | { ok: false; reason: string },
  requestId: string,
  metrics: MetricsRecorder = new MetricsRecorder(),
): Promise<Response> {
  const start = deps.now();

  if (!auth.ok) {
    // 503 (token not configured) is a 5xx, so it counts as an error; a 401
    // is the unauthorized refusal.
    const tokenMissing = auth.reason === "mcp_token_not_configured";
    metrics.add({
      name: "mcp:unauthorized",
      ms: deps.now() - start,
      error: tokenMissing,
      refused: !tokenMissing,
    });
    logLine("info", "mcp_request", {
      request_id: requestId,
      conversation_id: null,
      call_control_id: null,
      conversation_id_source: null,
      outcome: "rejected",
      reason: auth.reason,
      duration_ms: deps.now() - start,
    });
    return Response.json({ error: auth.reason }, { status: auth.reason === "mcp_token_not_configured" ? 503 : 401 });
  }

  const raw = await req.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logLine("error", "mcp_request", {
      request_id: requestId,
      conversation_id: null,
      call_control_id: null,
      conversation_id_source: null,
      outcome: "bad_json",
      duration_ms: deps.now() - start,
    });
    return Response.json({ error: "invalid json" }, { status: 400 });
  }

  const infos = extractRpcInfo(parsed);
  const first = infos[0] ?? null;
  const conversationId = first !== null ? first.conversationId : null;
  const conversationIdSource = first !== null ? first.conversationIdSource : null;
  const callControlId = first !== null ? first.callControlId : null;
  const endUserTarget = first !== null ? first.endUserTarget : null;
  const ctx = newToolContext(deps, requestId, conversationId, callControlId, endUserTarget, metrics);

  // An authenticated tools/call without a usable conversation id would be
  // refused by every gated tool; say so once at error level.
  for (const info of infos) {
    if (info.method === "tools/call" && info.conversationId === null) {
      logLine("error", "conversation_id_missing", {
        request_id: requestId,
        rpc_method: info.method,
        tool: info.tool,
        conversation_id: null,
        call_control_id: info.callControlId,
      });
    }
  }

  const server = makeMcpServer(ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless: Telnyx dials fresh per call
    enableJsonResponse: true, // JSON responses, no SSE streams
  });

  let response: Response;
  try {
    await server.connect(transport);
    response = await transport.handleRequest(req, { parsedBody: parsed });
  } catch (err) {
    logLine("error", "mcp_request", {
      request_id: requestId,
      conversation_id: conversationId,
      call_control_id: callControlId,
      conversation_id_source: conversationIdSource,
      outcome: "error",
      duration_ms: deps.now() - start,
      error: errorMessage(err),
    });
    response = Response.json(
      {
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      },
      { status: 500 },
    );
  } finally {
    void transport.close();
    void server.close();
  }

  for (const info of infos) {
    logLine("info", "mcp_request", {
      request_id: requestId,
      rpc_method: info.method,
      tool: info.tool,
      conversation_id: info.conversationId,
      call_control_id: info.callControlId,
      conversation_id_source: info.conversationIdSource,
      status: response.status,
      outcome: response.ok ? "ok" : `http_${response.status}`,
      duration_ms: deps.now() - start,
    });
  }
  return response;
}
