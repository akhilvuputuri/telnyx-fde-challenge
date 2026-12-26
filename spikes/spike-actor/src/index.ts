export { Counter } from "./counter";

import { randomUUID } from "node:crypto";

const KV_KEY_RE = /^[a-zA-Z0-9-_/=.]+$/;

function log(
  level: "info" | "error",
  event: string,
  fields: Record<string, unknown>
) {
  console.log(
    JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields })
  );
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const startedAt = Date.now();
    const requestId = randomUUID();
    const url = new URL(req.url);
    const method = req.method;
    const path = url.pathname;

    const json = (
      status: number,
      body: unknown,
      extra: Record<string, unknown> = {}
    ) => {
      log("info", "request", {
        request_id: requestId,
        method,
        path,
        status,
        duration_ms: Date.now() - startedAt,
        ...extra,
      });
      return Response.json(body, { status });
    };

    try {
      if (method === "GET" && (path === "/health" || path === "/health/")) {
        log("info", "request", {
          request_id: requestId,
          method,
          path,
          status: 200,
          duration_ms: Date.now() - startedAt,
        });
        return new Response("ok", { status: 200 });
      }

      const count = path.match(/^\/count\/([^/]+)$/);
      if (count && (method === "POST" || method === "GET")) {
        const name = decodeURIComponent(count[1]!);
        const stub = env.COUNTER.idFromName(name);
        const t0 = Date.now();
        const result = method === "POST" ? await stub.increment() : await stub.get();
        const actorMs = Date.now() - t0;
        return json(200, { name, count: result.count }, { actor_ms: actorMs });
      }

      if (path.startsWith("/kv/")) {
        const key = decodeURIComponent(path.slice("/kv/".length));
        if (!KV_KEY_RE.test(key)) {
          return json(400, { error: "invalid key", key });
        }

        if (method === "PUT") {
          const value = await req.text();
          const ttlParam = url.searchParams.get("ttl");
          const ttl = ttlParam === null ? undefined : Number(ttlParam);
          if (ttl !== undefined && (!Number.isFinite(ttl) || ttl < 1)) {
            return json(400, { error: "ttl must be a number >= 1", ttl: ttlParam });
          }
          const t0 = Date.now();
          await env.CACHE.put(key, value, ttl === undefined ? undefined : { expirationTtl: ttl });
          return json(200, { ok: true, key, size_bytes: value.length }, { kv_ms: Date.now() - t0 });
        }

        if (method === "GET") {
          const t0 = Date.now();
          const value = await env.CACHE.get(key);
          const kvMs = Date.now() - t0;
          if (value === null) {
            return json(404, { error: "not found", key }, { kv_ms: kvMs });
          }
          log("info", "request", {
            request_id: requestId,
            method,
            path,
            status: 200,
            duration_ms: Date.now() - startedAt,
            kv_ms: kvMs,
          });
          return new Response(value, {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        }
      }

      return json(404, { error: "not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log("error", "request_error", {
        request_id: requestId,
        method,
        path,
        status: 500,
        duration_ms: Date.now() - startedAt,
        error: message,
      });
      return Response.json(
        { error: message },
        { status: 500 }
      );
    }
  },
};
