// Shared test doubles for the trace reference function. The binding is a
// hand-rolled stub that exposes only trace() — exactly what the real
// reference ships — so no test can write a span through it.

import { setLogSink } from "../src/log.ts";
import type { CallTraceNamespace, TraceSpan } from "../src/trace.ts";

export const TRACE_ID_A = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
export const TRACE_ID_B = "1b2a9c3d-1f2b-4c3d-8e5f-6a7b8c9d0e1f";

export function span(overrides: Partial<TraceSpan> = {}): TraceSpan {
  return {
    at: 1_793_385_600_000,
    hop: "mcp",
    name: "get_parcel_status",
    request_id: "req-1",
    outcome: "ok",
    reason: null,
    duration_ms: 12,
    deps: [{ dep: "Parcel.getView", ms: 5, outcome: "ok" }],
    ...overrides,
  };
}

export interface StubBinding {
  namespaces: Map<string, TraceSpan[] | null>;
  env(bindings?: { [name: string]: unknown }): Env;
  calls(): string[];
  setTrace(id: string, spans: TraceSpan[] | null): void;
}

export function makeStubBinding(): StubBinding {
  const namespaces = new Map<string, TraceSpan[] | null>();
  const calls: string[] = [];
  const namespace: CallTraceNamespace = {
    idFromName: (name: string) => {
      const stub = {
        trace: async (): Promise<TraceSpan[] | null> => {
          calls.push(name);
          const stored = namespaces.get(name);
          return stored === undefined ? null : stored;
        },
      };
      return stub as unknown as ReturnType<CallTraceNamespace["idFromName"]>;
    },
  } as unknown as CallTraceNamespace;

  return {
    namespaces,
    calls: () => [...calls],
    setTrace: (id, spans) => {
      namespaces.set(id, spans);
    },
    env: (bindings) => {
      const env: Record<string, unknown> = { CALL_TRACE: namespace, ...bindings };
      return env as unknown as Env;
    },
  };
}

export interface LogCapture {
  lines: Record<string, unknown>[];
  restore(): void;
}

export function captureLogs(): LogCapture {
  const lines: Record<string, unknown>[] = [];
  setLogSink((line: string) => {
    lines.push(JSON.parse(line) as Record<string, unknown>);
  });
  return {
    lines,
    restore: () => {
      setLogSink((line: string) => {
        console.log(line);
      });
    },
  };
}
