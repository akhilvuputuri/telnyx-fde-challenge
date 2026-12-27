// A reference for the shared CallSession actor: parcel-hotline (backend/)
// ships the CallSession class and owns its spans; this function declares the
// same actor type under its own binding and ships no class. It only reads —
// trace() is the one method on its stub, so it cannot write a span or touch
// the conversation's verification state.

import { errorMessage, logLine } from "./log.ts";
import { renderErrorPage, renderIndexPage, renderTracePage, renderUnknownPage } from "./page.ts";
import { parseTracePath, type Trace } from "./trace.ts";

const UUID_WARNING = "not a UUID";

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const startedAt = Date.now();
    const requestId = crypto.randomUUID();
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    const respond = (status: number, body: string, contentType: string): Response => {
      logLine(status < 500 ? "info" : "error", "request", {
        request_id: requestId,
        method,
        path,
        status,
        duration_ms: Date.now() - startedAt,
      });
      return new Response(body, {
        status,
        headers: {
          "content-type": contentType,
          "cache-control": "no-store",
        },
      });
    };

    const json = (status: number, body: unknown): Response =>
      respond(status, `${JSON.stringify(body, null, 2)}\n`, "application/json; charset=utf-8");
    const html = (status: number, body: string): Response =>
      respond(status, body, "text/html; charset=utf-8");

    try {
      if (path === "/") {
        if (method !== "GET") return json(405, { error: "method not allowed" });
        return html(200, renderIndexPage());
      }

      if (path === "/health/liveness" || path === "/health/readiness") {
        if (method !== "GET") return json(405, { error: "method not allowed" });
        if (path === "/health/liveness") return json(200, { ok: true });
        // Readiness: the shared binding must be configured for trace() reads.
        const ready = (env as { CALL_TRACE?: unknown }).CALL_TRACE !== undefined;
        return json(ready ? 200 : 503, { ok: ready });
      }

      const parsed = parseTracePath(path);
      if (parsed !== null) {
        if (method !== "GET") return json(405, { error: "method not allowed" });
        if (parsed.id === null) {
          // Not a UUID: refuse without touching the shared actor.
          return parsed.json
            ? json(400, { error: UUID_WARNING })
            : html(400, `${UUID_WARNING}\n`);
        }
        let spans: Trace["spans"] | null;
        try {
          spans = await env.CALL_TRACE.idFromName(parsed.id).trace();
        } catch (err) {
          logLine("error", "trace_read", {
            request_id: requestId,
            trace_id: parsed.id,
            outcome: "error",
            error: errorMessage(err),
            duration_ms: Date.now() - startedAt,
          });
          return parsed.json
            ? json(503, { error: "trace_unavailable" })
            : html(503, renderErrorPage());
        }
        if (spans === null) {
          logLine("info", "trace_read", {
            request_id: requestId,
            trace_id: parsed.id,
            outcome: "unknown",
            duration_ms: Date.now() - startedAt,
          });
          return parsed.json
            ? json(404, { error: "unknown trace" })
            : html(404, renderUnknownPage(parsed.id));
        }
        logLine("info", "trace_read", {
          request_id: requestId,
          trace_id: parsed.id,
          outcome: "ok",
          spans: spans.length,
          duration_ms: Date.now() - startedAt,
        });
        const trace: Trace = { trace_id: parsed.id, spans };
        return parsed.json ? json(200, trace) : html(200, renderTracePage(trace));
      }

      return json(404, { error: "not found" });
    } catch (err) {
      logLine("error", "request", {
        request_id: requestId,
        method,
        path,
        status: 500,
        duration_ms: Date.now() - startedAt,
        error: errorMessage(err),
      });
      return json(500, { error: "internal server error" });
    }
  },
};
