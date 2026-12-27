// GET /health: no dependencies (served straight from index.ts).
// GET /health/deep: KV read, actor round trip and a real in-process MCP
// tools/list through handleMcpPost, each with a 3 s timeout. 200 when all
// pass, else 503.

import { withTimeout } from "./util.ts";
import { FLAGS_KV_KEY } from "./flags.ts";
import { mcpToolsListCheck } from "./mcp.ts";
import { makeDeps } from "./deps.ts";
import { logLine } from "./log.ts";

export interface CheckResult {
  ok: boolean;
  ms: number;
  error?: string;
}

export function failedCheckSummary(entries: Array<[string, CheckResult]>): string {
  return entries
    .filter(([, check]) => !check.ok)
    .map(([name, check]) => `${name}: ${check.error ?? "failed"}`)
    .join("; ");
}

const CHECK_TIMEOUT_MS = 3_000;

export interface DeepCheckResult {
  ok: boolean;
  checks: {
    kv: CheckResult;
    actor: CheckResult;
    mcp_tools_list: CheckResult;
  };
}

export async function deepHealth(env: Env): Promise<DeepCheckResult> {
  const run = async (fn: () => Promise<void>): Promise<CheckResult> => {
    const start = Date.now();
    const raced = await withTimeout(
      (async () => {
        await fn();
      })(),
      CHECK_TIMEOUT_MS,
    );
    if (raced.ok) return { ok: true, ms: Date.now() - start };
    return {
      ok: false,
      ms: Date.now() - start,
      error: raced.timedOut ? "timeout after 3000ms" : (raced.error ?? "failed"),
    };
  };

  const deps = makeDeps(env);

  const [kv, actor, mcp] = await Promise.all([
    run(async () => {
      await env.FLAGS.get(FLAGS_KV_KEY); // any value (or none) is a pass
    }),
    run(async () => {
      const ping = await env.PARCEL.idFromName("healthcheck").ping();
      if (!ping.ok) throw new Error("actor ping did not return ok");
    }),
    run(async () => {
      const result = await mcpToolsListCheck(deps);
      if (!result.ok) throw new Error(result.error ?? "tools/list failed");
    }),
  ]);
  const mcpCheck: CheckResult = {
    ok: mcp.ok,
    ms: mcp.ms,
    ...(mcp.ok ? {} : { error: mcp.error }),
  };

  const ok = kv.ok && actor.ok && mcpCheck.ok;
  logLine(ok ? "info" : "error", "health_deep", {
    request_id: null,
    trace_id: null,
    outcome: ok ? "ok" : "failed",
    kv_ms: kv.ms,
    actor_ms: actor.ms,
    mcp_ms: mcpCheck.ms,
    duration_ms: Math.max(kv.ms, actor.ms, mcpCheck.ms),
    error: ok
      ? null
      : failedCheckSummary([
          ["kv", kv],
          ["actor", actor],
          ["mcp_tools_list", mcpCheck],
        ]),
  });

  return {
    ok,
    checks: { kv, actor, mcp_tools_list: mcpCheck },
  };
}
