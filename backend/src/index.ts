// Routing only. The umbrella manifest (telnyx.toml) points here; this module
// exports the four StatefulActor classes the [[actors]] bindings name, plus
// the fetch handler.
//
//  GET  /health            200, no dependencies
//  GET  /health/deep        KV + actor + in-process MCP tools/list, 200/503
//  POST /webhook/variables  the assistant's dynamic-variables webhook
//  POST /mcp                stateless Streamable HTTP MCP (JSON responses);
//                           other methods on /mcp answer 405

export { Parcel } from "./actors/parcel.ts";
export { DeliverySlot } from "./actors/deliverySlot.ts";
export { CallerProfile } from "./actors/callerProfile.ts";
export { CallSession } from "./actors/callSession.ts";

import { randomUUID } from "node:crypto";
import { checkBearer } from "./auth.ts";
import { MCP_TOKEN_ENV, TELNYX_PUBLIC_KEY_ENV } from "./auth.ts";
import { deepHealth } from "./health.ts";
import { handleMcpPost } from "./mcp.ts";
import { handleVariablesWebhook } from "./webhook.ts";
import { makeDeps } from "./deps.ts";
import { logLine, errorMessage } from "./log.ts";

function jsonResponse(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const startedAt = Date.now();
    const requestId = randomUUID();
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    const respond = (status: number, body: unknown, extra: Record<string, unknown> = {}): Response => {
      logLine("info", "request", {
        request_id: requestId,
        method,
        path,
        status,
        duration_ms: Date.now() - startedAt,
        ...extra,
      });
      return jsonResponse(status, body);
    };

    try {
      if (path === "/health") {
        if (method !== "GET") return respond(405, { error: "method not allowed" });
        return respond(200, { ok: true });
      }

      if (path === "/health/deep") {
        if (method !== "GET") return respond(405, { error: "method not allowed" });
        const result = await deepHealth(env);
        return respond(result.ok ? 200 : 503, result);
      }

      if (path === "/webhook/variables") {
        if (method !== "POST") return respond(405, { error: "method not allowed" });
        const rawBody = await req.text();
        const outcome = await handleVariablesWebhook(
          rawBody,
          {
            timestampHeader: req.headers.get("telnyx-timestamp"),
            signatureHeader: req.headers.get("telnyx-signature-ed25519"),
          },
          {
            requestId,
            deps: makeDeps(env),
            publicKey: process.env[TELNYX_PUBLIC_KEY_ENV],
          },
        );
        return respond(outcome.status, outcome.body, {
          trace_id: null, // the webhook's own log line carries the trace id
        });
      }

      if (path === "/mcp") {
        if (method !== "POST") {
          return respond(
            405,
            {
              jsonrpc: "2.0",
              error: { code: -32000, message: "Method Not Allowed: MCP requires POST" },
              id: null,
            },
          );
        }
        const auth = checkBearer(
          req.headers.get("authorization"),
          process.env[MCP_TOKEN_ENV],
        );
        const response = await handleMcpPost(req, makeDeps(env), auth, requestId);
        logLine("info", "request", {
          request_id: requestId,
          method,
          path,
          status: response.status,
          duration_ms: Date.now() - startedAt,
        });
        return response;
      }

      return respond(404, { error: "not found" });
    } catch (err) {
      logLine("error", "request", {
        request_id: requestId,
        method,
        path,
        status: 500,
        duration_ms: Date.now() - startedAt,
        error: errorMessage(err),
      });
      return jsonResponse(500, { error: "internal server error" });
    }
  },
};
