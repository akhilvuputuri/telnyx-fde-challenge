// Routing only. The umbrella manifest (telnyx.toml) points here; this module
// exports the six StatefulActor classes the [[actors]] bindings name, plus
// the fetch handler.
//
//  GET  /health            200, no dependencies
//  GET  /call              200, the static browser call page, no dependencies
//  GET  /health/deep        KV + actor + in-process MCP tools/list, 200/503
//  GET  /metrics.json       aggregates from the Metrics actor, no auth,
//                           Cache-Control: no-store (503 when the actor fails)
//  GET  /cases/<ticket_id>  a stored case file, bearer auth (spec 26)
//  POST /webhook/variables  the assistant's dynamic-variables webhook
//  POST /mcp                stateless Streamable HTTP MCP (JSON responses);
//                           other methods on /mcp answer 405

export { Parcel } from "./actors/parcel.ts";
export { DeliverySlot } from "./actors/deliverySlot.ts";
export { CallerProfile } from "./actors/callerProfile.ts";
export { CallSession } from "./actors/callSession.ts";
export { CaseWriter } from "./actors/caseWriter.ts";
export { Metrics } from "./actors/metrics.ts";

import { randomUUID } from "node:crypto";
import { checkBearer } from "./auth.ts";
import { MCP_TOKEN_ENV, TELNYX_PUBLIC_KEY_ENV } from "./auth.ts";
import { deepHealth } from "./health.ts";
import { callPageHtml } from "./callPage.ts";
import { handleMcpPost } from "./mcp.ts";
import { handleCaseGet } from "./cases.ts";
import { handleVariablesWebhook } from "./webhook.ts";
import { makeDeps } from "./deps.ts";
import { MetricsRecorder, recordMetrics } from "./metrics.ts";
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

      if (path === "/call") {
        if (method !== "GET") return respond(405, { error: "method not allowed" });
        const response = new Response(callPageHtml(), {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          },
        });
        logLine("info", "request", {
          request_id: requestId,
          method,
          path,
          status: 200,
          duration_ms: Date.now() - startedAt,
        });
        return response;
      }

      if (path === "/health/deep") {
        if (method !== "GET") return respond(405, { error: "method not allowed" });
        const result = await deepHealth(env);
        return respond(result.ok ? 200 : 503, result);
      }

      if (path === "/metrics.json") {
        if (method !== "GET") return respond(405, { error: "method not allowed" });
        // Aggregates only (no phone numbers, tracking numbers or ids), no
        // auth, and never cached.
        try {
          const deps = makeDeps(env);
          const report = await deps.metrics.snapshot(deps.now());
          const response = respond(200, report);
          response.headers.set("cache-control", "no-store");
          return response;
        } catch (err) {
          return respond(503, { error: "metrics_unavailable" }, {
            error: errorMessage(err),
          });
        }
      }

      if (path === "/webhook/variables") {
        if (method !== "POST") return respond(405, { error: "method not allowed" });
        const rawBody = await req.text();
        const deps = makeDeps(env);
        const metrics = new MetricsRecorder();
        const outcome = await handleVariablesWebhook(
          rawBody,
          {
            timestampHeader: req.headers.get("telnyx-timestamp"),
            signatureHeader: req.headers.get("telnyx-signature-ed25519"),
          },
          {
            requestId,
            deps,
            publicKey: process.env[TELNYX_PUBLIC_KEY_ENV],
            metrics,
          },
        );
        const response = respond(outcome.status, outcome.body, {
          trace_id: null, // the webhook's own log line carries the trace id
        });
        // One Metrics actor call per request, after the response is ready,
        // never awaited: recording cannot delay or fail the response.
        recordMetrics(deps.metrics, metrics.snapshot(), requestId, deps.now());
        return response;
      }

      if (path === "/cases" || path.startsWith("/cases/")) {
        if (method !== "GET") return respond(405, { error: "method not allowed" });
        // Same bearer token as /mcp, same constant-time check.
        const auth = checkBearer(
          req.headers.get("authorization"),
          process.env[MCP_TOKEN_ENV],
        );
        const outcome = await handleCaseGet(
          path.slice("/cases/".length),
          auth,
          env,
          requestId,
        );
        return respond(outcome.status, outcome.body, { outcome: outcome.reason });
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
        const deps = makeDeps(env);
        const metrics = new MetricsRecorder();
        const response = await handleMcpPost(req, deps, auth, requestId, metrics);
        logLine("info", "request", {
          request_id: requestId,
          method,
          path,
          status: response.status,
          duration_ms: Date.now() - startedAt,
        });
        // Same as the webhook path: fire-and-forget metric flush.
        recordMetrics(deps.metrics, metrics.snapshot(), requestId, deps.now());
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
