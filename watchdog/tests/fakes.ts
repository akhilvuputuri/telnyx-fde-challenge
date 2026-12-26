import type { ActorContext, AlarmInfo } from "@telnyx/edge-runtime";
import { Watch } from "../src/actors/watch.ts";
import { STATE_KEY } from "../src/actors/watch.ts";
import { setLogSink } from "../src/log.ts";
import type { CheckName, FetchLike, WatchFetchInit } from "../src/checks.ts";
import type { WatchState } from "../src/state.ts";

export class FakeWatchStorage {
  map: Map<string, unknown> = new Map();
  alarmAt: number | null = null;
  events: string[] = [];
  failNextPut = false;

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.map.has(key) ? (this.map.get(key) as T) : undefined;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.events.push("put");
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new Error("storage put failed (injected)");
    }
    this.map.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }

  async setAlarm(when: number): Promise<void> {
    this.events.push(`setAlarm:${when}`);
    this.alarmAt = when;
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }

  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }

  deleteAll(): Promise<void> {
    this.map.clear();
    this.alarmAt = null;
    return Promise.resolve();
  }

  state(): WatchState {
    return (this.map.get(STATE_KEY) as WatchState | undefined) ?? null as unknown as WatchState;
  }
}

export interface WatchHostOptions {
  now?: () => number;
  fetchFn?: FetchLike;
  target?: string;
  alertUrl?: string;
}

export interface WatchHost {
  actor: Watch;
  storage: FakeWatchStorage;
}

export function makeWatchHost(opts: WatchHostOptions = {}): WatchHost {
  const storage = new FakeWatchStorage();
  const ctx = {
    id: "global",
    storage,
    setAlarm: (when: number) => storage.setAlarm(when),
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  } as unknown as ActorContext;
  const env = {
    NOW: opts.now,
    FETCH: opts.fetchFn,
    TARGET: opts.target,
    ALERT_URL: opts.alertUrl,
  } as unknown as Env;
  return { actor: new Watch(ctx, env), storage };
}

export const ALARM: AlarmInfo = { retryCount: 0, isRetry: false };

export function okJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function emptyStatus(status: number): Response {
  return new Response(null, { status });
}

export interface RecordedCall {
  url: string;
  init: WatchFetchInit;
}

export function recordingFetch(
  handler: (call: RecordedCall, index: number) => Response | Promise<Response>,
  trace?: string[],
): { fetchFn: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchFn = async (url: string, init: WatchFetchInit): Promise<Response> => {
    const call = { url, init: { ...init } };
    const index = calls.push(call) - 1;
    if (trace !== undefined) trace.push(`fetch:${url}`);
    return handler(call, index);
  };
  return { fetchFn, calls };
}

const HOTLINE_PATHS: [suffix: string, name: CheckName][] = [
  ["/health/deep", "deep"],
  ["/mcp", "auth"],
  ["/webhook/variables", "webhook"],
  ["/metrics.json", "errors"],
];

export function hotlineFetch(
  overrides: Partial<Record<CheckName, () => Response | Promise<Response>>> = {},
): FetchLike {
  const defaults: Record<CheckName, () => Response> = {
    deep: () => okJson({ ok: true, checks: {} }),
    auth: () => emptyStatus(401),
    webhook: () => emptyStatus(401),
    errors: () => emptyStatus(404),
  };
  return async (url: string, init: WatchFetchInit): Promise<Response> => {
    for (const [suffix, name] of HOTLINE_PATHS) {
      if (url === `https://hotline.test${suffix}`) {
        const override = overrides[name];
        return (override ?? defaults[name])();
      }
    }
    return emptyStatus(404);
  };
}

export interface LogCapture {
  lines: Record<string, unknown>[];
  restore(): void;
}

export function captureLogs(): LogCapture {
  const lines: Record<string, unknown>[] = [];
  const original = console.log;
  setLogSink((line: string) => {
    lines.push(JSON.parse(line) as Record<string, unknown>);
  });
  return {
    lines,
    restore: () => {
      setLogSink((line: string) => {
        original(line);
      });
    },
  };
}

export function clock(startMs = 1_700_000_000_000): {
  now: () => number;
  advance: (ms: number) => void;
  set: (ms: number) => void;
} {
  let t = startMs;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    set: (ms: number) => {
      t = ms;
    },
  };
}
