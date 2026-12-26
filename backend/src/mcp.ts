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
import { logLine, errorMessage } from "./log.ts";

const GENERIC_FAILURE_SAY =
  "I'm sorry, I'm having a little trouble right now. Please try again in a moment.";

export function newToolContext(
  deps: HotlineDeps,
  requestId: string,
  conversationId: string | null,
  callControlId: string | null,
): ToolContext {
  return {
    requestId,
    conversationId,
    callControlId,
    deps,
    actorMs: 0,
    kvMs: 0,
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
      let result;
      try {
        result = await callTool(ctx, name, args);
      } catch (err) {
        logLine("error", "tool_call", {
          request_id: ctx.requestId,
          trace_id: ctx.conversationId ?? ctx.callControlId,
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
        trace_id: ctx.conversationId ?? ctx.callControlId,
        tool: name,
        outcome: result.ok ? "ok" : (result.reason ?? "refused"),
        duration_ms: ctx.deps.now() - start,
        actor_ms: ctx.actorMs,
        kv_ms: ctx.kvMs,
      });
      // One JSON text block: a short voice-friendly `say` plus fields.
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );

  return server;
}

// In-process MCP tools/list used by GET /health/deep: registers the real
// handler on a real SDK Server instance and checks the list shape.
export function mcpToolsListCheck(): { ok: boolean; ms: number; error?: string } {
  const start = Date.now();
  try {
    const tools = listTools();
    const server = new Server(
      { name: "parcel-hotline-health", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
    void server.close();
    if (tools.length !== TOOL_COUNT) {
      return {
        ok: false,
        ms: Date.now() - start,
        error: `expected ${TOOL_COUNT} tools, found ${tools.length}`,
      };
    }
    return { ok: true, ms: Date.now() - start };
  } catch (err) {
    return { ok: false, ms: Date.now() - start, error: errorMessage(err) };
  }
}

interface RpcInfo {
  method?: string;
  tool?: string;
  conversationId?: string;
  callControlId?: string;
}

function extractRpcInfo(body: unknown): RpcInfo[] {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  return messages
    .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
    .map((m) => {
      const params = (m["params"] ?? {}) as Record<string, unknown>;
      const tool =
        m["method"] === "tools/call" && typeof params["name"] === "string"
          ? (params["name"] as string)
          : undefined;
      const meta = params["_meta"] as Record<string, unknown> | undefined;
      const conversationId =
        meta && typeof meta["telnyx_conversation_id"] === "string"
          ? (meta["telnyx_conversation_id"] as string)
          : undefined;
      const callControlId =
        meta && typeof meta["telnyx_call_control_id"] === "string"
          ? (meta["telnyx_call_control_id"] as string)
          : undefined;
      return {
        method: typeof m["method"] === "string" ? (m["method"] as string) : undefined,
        tool,
        conversationId,
        callControlId,
      };
    });
}

// POST /mcp body: stateless per-request MCP with JSON responses.
export async function handleMcpPost(
  req: Request,
  deps: HotlineDeps,
  auth: { ok: true } | { ok: false; reason: string },
  requestId: string,
): Promise<Response> {
  if (!auth.ok) {
    logLine("info", "mcp_request", {
      request_id: requestId,
      trace_id: null,
      outcome: "rejected",
      reason: auth.reason,
      duration_ms: 0,
    });
    return Response.json({ error: auth.reason }, { status: auth.reason === "mcp_token_not_configured" ? 503 : 401 });
  }

  const start = deps.now();
  const raw = await req.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logLine("error", "mcp_request", {
      request_id: requestId,
      trace_id: null,
      outcome: "bad_json",
      duration_ms: deps.now() - start,
    });
    return Response.json({ error: "invalid json" }, { status: 400 });
  }

  const infos = extractRpcInfo(parsed);
  const first = infos[0] ?? {};
  const conversationId = first.conversationId ?? null;
  const callControlId = first.callControlId ?? null;
  const ctx = newToolContext(deps, requestId, conversationId, callControlId);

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
      trace_id: conversationId ?? callControlId,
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
      trace_id: info.conversationId ?? info.callControlId ?? null,
      rpc_method: info.method,
      tool: info.tool,
      status: response.status,
      outcome: response.ok ? "ok" : `http_${response.status}`,
      duration_ms: deps.now() - start,
    });
  }
  return response;
}
