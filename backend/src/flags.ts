// Feature flags in KV key flags/v1 (JSON), cached in memory for 60 s.
// On the webhook path the cache is consulted first; if cold, we wait at
// most 700 ms for KV, then serve defaults and refresh in the background.
// The tool path (hold/confirm/escalation) is fail-closed instead: it waits
// up to FLAGS_TOOL_BUDGET_MS, may serve a stale cached value, and otherwise
// tells the caller the flags are unavailable (never silently enabled).
// KV reads cost ~1 s on this platform, so cold reads usually lose the
// webhook's short race.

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
export const FLAGS_BUDGET_MS = 700;
export const FLAGS_TOOL_BUDGET_MS = 3_000;

export type FlagSource = "cache" | "kv" | "defaults";
export type FlagDegraded = null | "timeout" | "error" | "invalid" | "stale";

export interface FlagsResult {
  flags: Flags;
  source: FlagSource;
  degraded: FlagDegraded;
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
    if (this.cache !== null && at - this.cache.at < FLAGS_CACHE_MS) {
      return { flags: this.cache.flags, source: "cache", degraded: null };
    }

    const raced = await withTimeout(Promise.resolve(this.options.read()), budgetMs);
    if (raced.ok) {
      const flags = parseFlags(raced.value ?? null);
      if (flags !== null) {
        this.cache = { flags, at };
        return { flags, source: "kv", degraded: null };
      }
      // KV answered but the value is unusable: serve defaults for now and
      // retry on a later webhook (do not cache a broken value for 60 s).
      return { flags: { ...DEFAULT_FLAGS }, source: "defaults", degraded: "invalid" };
    }

    if (raced.timedOut) {
      // Cold and slow: defaults now, refresh in the background (if allowed).
      this.refreshInBackground();
      return { flags: { ...DEFAULT_FLAGS }, source: "defaults", degraded: "timeout" };
    }

    // The read itself failed: defaults, and also refresh in the background.
    this.refreshInBackground();
    return { flags: { ...DEFAULT_FLAGS }, source: "defaults", degraded: "error" };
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
  async getRequired(budgetMs: number = FLAGS_TOOL_BUDGET_MS): Promise<FlagsResult | null> {
    const at = this.now();
    if (this.cache !== null && at - this.cache.at < FLAGS_CACHE_MS) {
      return { flags: this.cache.flags, source: "cache", degraded: null };
    }
    const raced = await withTimeout(Promise.resolve(this.options.read()), budgetMs);
    if (raced.ok) {
      const flags = parseFlags(raced.value ?? null);
      if (flags !== null) {
        this.cache = { flags, at: this.now() };
        return { flags, source: "kv", degraded: null };
      }
    }
    this.refreshInBackground();
    if (this.cache !== null) {
      return { flags: this.cache.flags, source: "cache", degraded: "stale" };
    }
    return null;
  }
}
