import { withTimeout } from "./util.ts";

export type CheckName = "deep" | "auth" | "webhook" | "errors";
export const CHECK_NAMES: readonly CheckName[] = ["deep", "auth", "webhook", "errors"];

export type Outcome = "pass" | "fail" | "unavailable";

export interface EvalResult {
  outcome: Outcome;
  reason: string | null;
}

export interface WatchFetchInit {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

export type FetchLike = (url: string, init: WatchFetchInit) => Promise<Response>;

export type ParsedBody = { ok: true; value: unknown } | { ok: false };

export interface CheckResult {
  name: CheckName;
  outcome: Outcome;
  reason: string | null;
  http_status: number | null;
  latency_ms: number;
  error_detail: string | null;
}

export interface RunChecksOpts {
  target: string;
  fetchFn: FetchLike;
  now: () => number;
  timeoutMs: number;
}

function fail(reason: string): EvalResult {
  return { outcome: "fail", reason };
}

function pass(): EvalResult {
  return { outcome: "pass", reason: null };
}

function asObject(v: unknown): Record<string, unknown> | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

export function evalDeep(status: number, body: ParsedBody): EvalResult {
  if (status !== 200) return fail(`http_${status}`);
  if (!body.ok) return fail("bad_json");
  const v = asObject(body.value);
  if (v === null) return fail("bad_shape");
  return v.ok === true ? pass() : fail("not_ok");
}

export function evalAuth(status: number): EvalResult {
  if (status === 401) return pass();
  if (status === 200) return fail("open_door");
  if (status === 503) return fail("secret_missing");
  return fail(`http_${status}`);
}

export function evalWebhook(status: number): EvalResult {
  if (status === 401) return pass();
  if (status === 200) return fail("open_door");
  if (status === 503) return fail("secret_missing");
  return fail(`http_${status}`);
}

function numberOr(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function readFiveMinuteWindow(value: unknown): Record<string, unknown> | null {
  const obj = asObject(value);
  if (obj === null) return null;
  return asObject(obj.last_5_minutes);
}

export interface MetricsBreach {
  name: string;
  errors: number;
  count: number;
  refused: number;
  denominator: number;
  rate: number;
}

export function findMetricsBreach(
  window: Record<string, unknown>,
): MetricsBreach | null {
  for (const [name, entry] of Object.entries(window)) {
    const stats = asObject(entry);
    if (stats === null) continue;
    const errors = numberOr(stats.errors) ?? 0;
    if (errors < 3) continue;
    const count = numberOr(stats.count) ?? 0;
    const refused = numberOr(stats.refused) ?? 0;
    const denominator = count - refused;
    const rate = denominator > 0 ? errors / denominator : 1;
    if (denominator <= 0 || rate >= 0.2) {
      return { name, errors, count, refused, denominator, rate };
    }
  }
  return null;
}

export function evalMetrics(status: number, body: ParsedBody): EvalResult {
  if (status === 404) return { outcome: "unavailable", reason: "not_available" };
  if (status !== 200) return fail(`http_${status}`);
  if (!body.ok) return fail("bad_json");
  const window = readFiveMinuteWindow(body.value);
  if (window === null) return fail("no_5m_window");
  const breach = findMetricsBreach(window);
  if (breach !== null) return fail(`error_rate:${breach.name}`);
  return pass();
}

function parseBody(text: string): ParsedBody {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function result(name: CheckName, evaluated: EvalResult, status: number, latencyMs: number): CheckResult {
  return {
    name,
    outcome: evaluated.outcome,
    reason: evaluated.reason,
    http_status: status,
    latency_ms: latencyMs,
    error_detail: null,
  };
}

async function runOne(name: CheckName, opts: RunChecksOpts): Promise<CheckResult> {
  const t0 = opts.now();
  const attempt = async (): Promise<CheckResult> => {
    if (name === "auth" || name === "webhook") {
      const path = name === "auth" ? "/mcp" : "/webhook/variables";
      const resp = await opts.fetchFn(`${opts.target}${path}`, {
        method: "POST",
        headers: { accept: "application/json" },
      });
      const status = resp.status;
      const latency = opts.now() - t0;
      if (name === "auth") return result(name, evalAuth(status), status, latency);
      return result(name, evalWebhook(status), status, latency);
    }
    if (name === "deep") {
      const resp = await opts.fetchFn(`${opts.target}/health/deep`, {
        method: "GET",
        headers: { accept: "application/json" },
      });
      const status = resp.status;
      const text = await resp.text();
      const latency = opts.now() - t0;
      return result(name, evalDeep(status, parseBody(text)), status, latency);
    }
    const resp = await opts.fetchFn(`${opts.target}/metrics.json`, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    const status = resp.status;
    const text = await resp.text();
    const latency = opts.now() - t0;
    return result(name, evalMetrics(status, parseBody(text)), status, latency);
  };
  const raced = await withTimeout(attempt(), opts.timeoutMs);
  if (raced.ok) return raced.value;
  if (raced.timedOut) {
    return {
      name,
      outcome: "fail",
      reason: "timeout",
      http_status: null,
      latency_ms: opts.now() - t0,
      error_detail: null,
    };
  }
  return {
    name,
    outcome: "fail",
    reason: "network_error",
    http_status: null,
    latency_ms: opts.now() - t0,
    error_detail: raced.error ?? null,
  };
}

export async function runChecks(opts: RunChecksOpts): Promise<CheckResult[]> {
  return Promise.all(CHECK_NAMES.map((name) => runOne(name, opts)));
}
