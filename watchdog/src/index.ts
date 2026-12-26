export { Watch } from "./actors/watch.ts";

import { randomUUID } from "node:crypto";
import { renderStatusPage } from "./page.ts";
import { GLOBAL_NAME, statusHttpStatus } from "./state.ts";
import { logLine, errorMessage } from "./log.ts";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const startedAt = Date.now();
    const requestId = randomUUID();
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;
    const watch = () => env.WATCH.idFromName(GLOBAL_NAME);

    const respond = (status: number, body: unknown, contentType?: string): Response => {
      logLine("info", "request", {
        request_id: requestId,
        method,
        path,
        status,
        duration_ms: Date.now() - startedAt,
      });
      const text = typeof body === "string" && contentType !== undefined ? body : JSON.stringify(body);
      return new Response(text, {
        status,
        headers: {
          "content-type": contentType ?? "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    };

    try {
      if (path === "/start") {
        if (method !== "GET") return respond(405, { error: "method not allowed" });
        return respond(200, await watch().start());
      }
      if (path === "/status.json") {
        if (method !== "GET") return respond(405, { error: "method not allowed" });
        const payload = await watch().status();
        return respond(statusHttpStatus(payload), payload);
      }
      if (path === "/") {
        if (method !== "GET") return respond(405, { error: "method not allowed" });
        const payload = await watch().status();
        return respond(200, renderStatusPage(payload), "text/html; charset=utf-8");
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
