// Feature flags in KV key flags/v1 (JSON), cached in memory for 60 s.
// On the webhook path the cache is consulted first; the KV wait is only
// paid when the cache is empty or older than FLAGS_STALE_MAX_MS (10 min),
// and then it is raced against FLAGS_BUDGET_MS (2 s). A cache between
// 60 s and 10 min old is served immediately (`stale_ms` says by how much)
// and refreshed in the background, so ordinary callers never repeat the
// wait. KV reads have measured 644-1110 ms on this platform (see FINDINGS
// "Flag time limit"), well over the 700 ms this budget once was.
// The tool path (hold/confirm/escalation, getRequired) is fail-closed
// instead: it waits up to FLAGS_TOOL_BUDGET_MS, may serve a stale cached
// value, and otherwise tells the caller the flags are unavailable (never
// silently enabled). Its freshness rule stays 60 s — the tools are what
// enforce a switched-off feature, so it must take effect within 60 s.

import { withTimeout } from "./util.ts";
import { logLine } from "./log.ts";

export interface Flags {
  reschedule_enabled: boolean;
  escalation_enabled: boolean;
}

export const DEFAULT_FLAGS: Flags = {
  reschedule_enabled: true,
  escalation_enabled: true,
};

export const FLAGS_KV_KEY = "flags/v1";
export const FLAGS_CACHE_MS = 60_000;
export const FLAGS_BUDGET_MS = 2_000;
// On the webhook path, a cached value is served (not waited for) until it
// is this old; an empty or older cache waits for KV under FLAGS_BUDGET_MS.
export const FLAGS_STALE_MAX_MS = 600_000;
export const FLAGS_TOOL_BUDGET_MS = 3_000;

export type FlagSource = "cache" | "kv" | "defaults";
export type FlagDegraded = null | "timeout" | "error" | "invalid" | "stale";

export interface FlagsResult {
  flags: Flags;
  source: FlagSource;
  degraded: FlagDegraded;
  // Age in ms of a cached value served without waiting for KV; null when
  // the value is fresh or came from KV/defaults.
  stale_ms: number | null;
}

export interface FlagsServiceOptions {
  read: () => Promise<string | null>;
  now?: () => number;
  // Tests disable the background refresh so stray timers can't hang the runner.
  background?: boolean;
}

function parseFlags(raw: string | null): Flags | null {
  if (raw === null) return { ...DEFAULT_FLAGS }; // key absent -> defaults, not an error
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const flags: Flags = { ...DEFAULT_FLAGS };
  const reschedule = record["reschedule_enabled"];
  const escalation = record["escalation_enabled"];
  if (typeof reschedule === "boolean") flags.reschedule_enabled = reschedule;
  if (typeof escalation === "boolean") flags.escalation_enabled = escalation;
  return flags;
}

export class FlagsService {
  private readonly options: FlagsServiceOptions;
  private cache: { flags: Flags; at: number } | null = null;
  private refreshing = false;

  constructor(options: FlagsServiceOptions) {
    this.options = { background: true, ...options };
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  async get(budgetMs: number = FLAGS_BUDGET_MS): Promise<FlagsResult> {
    const at = this.now();
    if (this.cache !== null) {
      const age = at - this.cache.at;
      if (age < FLAGS_CACHE_MS) {
        return { flags: this.cache.flags, source: "cache", degraded: null, stale_ms: null };
      }
      // Older than 60 s but younger than 10 min: answer with the cached
      // value immediately and refresh in the background, so the wait is
      // never repeated. Only an empty or > 10 min cache waits for KV.
      if (age < FLAGS_STALE_MAX_MS) {
        this.refreshInBackground();
        return { flags: this.cache.flags, source: "cache", degraded: null, stale_ms: age };
      }
    }

    const raced = await withTimeout(Promise.resolve(this.options.read()), budgetMs);
    if (raced.ok) {
      const flags = parseFlags(raced.value ?? null);
      if (flags !== null) {
        this.cache = { flags, at };
        return { flags, source: "kv", degraded: null, stale_ms: null };
      }
      // KV answered but the value is unusable: serve defaults for now and
      // retry on a later webhook (do not cache a broken value for 60 s).
      return {
        flags: { ...DEFAULT_FLAGS },
        source: "defaults",
        degraded: "invalid",
        stale_ms: null,
      };
    }

    if (raced.timedOut) {
      // Cold and slow: defaults now, refresh in the background (if allowed).
      this.refreshInBackground();
      return {
        flags: { ...DEFAULT_FLAGS },
        source: "defaults",
        degraded: "timeout",
        stale_ms: null,
      };
    }

    // The read itself failed: defaults, and also refresh in the background.
    this.refreshInBackground();
    return {
      flags: { ...DEFAULT_FLAGS },
      source: "defaults",
      degraded: "error",
      stale_ms: null,
    };
  }

  private refreshInBackground(): void {
    if (!this.options.background || this.refreshing) return;
    this.refreshing = true;
    const attempt = this.options.read();
    attempt
      .then((raw) => {
        const flags = parseFlags(raw);
        if (flags !== null) {
          this.cache = { flags, at: this.now() };
        }
      })
      .catch(() => {
        // Background refresh is best effort; the next request retries.
      })
      .finally(() => {
        this.refreshing = false;
      });
  }

  // Fail-closed read for the tool path: wait up to budgetMs for KV, fall
  // back to a stale cached value when the read fails, and return null when
  // there is nothing trustworthy to serve — the caller must then refuse.
  // Unlike get(), freshness here stays the 60 s FLAGS_CACHE_MS rule: the
  // tools are what enforce a switched-off feature, so it must take effect
  // within 60 s.
  async getRequired(budgetMs: number = FLAGS_TOOL_BUDGET_MS): Promise<FlagsResult | null> {
    const at = this.now();
    if (this.cache !== null && at - this.cache.at < FLAGS_CACHE_MS) {
      return { flags: this.cache.flags, source: "cache", degraded: null, stale_ms: null };
    }
    const raced = await withTimeout(Promise.resolve(this.options.read()), budgetMs);
    if (raced.ok) {
      const flags = parseFlags(raced.value ?? null);
      if (flags !== null) {
        this.cache = { flags, at: this.now() };
        return { flags, source: "kv", degraded: null, stale_ms: null };
      }
    }
    this.refreshInBackground();
    if (this.cache !== null) {
      return {
        flags: this.cache.flags,
        source: "cache",
        degraded: "stale",
        stale_ms: at - this.cache.at,
      };
    }
    return null;
  }
}
