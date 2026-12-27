// Test doubles for unit tests. Deliberately NOT a reimplementation of the
// actors: the real StatefulActor subclasses (Parcel, DeliverySlot,
// CallerProfile, CallSession, Metrics) are instantiated here exactly as the
// platform runtime instantiates them — `new Subclass(ctx, env)` with `ctx`
// supplying only `id` and a storage surface. A keyed promise queue mirrors
// the platform's serialised per-instance dispatch, and a single alarm slot
// per instance stands in for `ctx.storage.setAlarm`; tests can fire it to
// run the real `alarm()` handler.

import type { ActorContext, ActorNamespace, AlarmInfo } from "@telnyx/edge-runtime";
import { Parcel } from "../src/actors/parcel.ts";
import type { ParcelState } from "../src/actors/parcel.ts";
import { PARCEL_STATE_KEY } from "../src/actors/parcel.ts";
import { DeliverySlot } from "../src/actors/deliverySlot.ts";
import type { SlotState } from "../src/actors/deliverySlot.ts";
import { SLOT_STATE_KEY } from "../src/actors/deliverySlot.ts";
import { CallerProfile } from "../src/actors/callerProfile.ts";
import type { ProfileState } from "../src/actors/callerProfile.ts";
import { PROFILE_STATE_KEY } from "../src/actors/callerProfile.ts";
import { CallSession } from "../src/actors/callSession.ts";
import { TRACE_KEY, SESSION_STATE_KEY } from "../src/actors/callSession.ts";
import type { TraceSpan, SessionState } from "../src/actors/callSession.ts";
import { CaseWriter } from "../src/actors/caseWriter.ts";
import { CASE_WRITER_STATE_KEY } from "../src/actors/caseWriter.ts";
import type { CaseWriterState } from "../src/actors/caseWriter.ts";
import type { PendingCaseFile } from "../src/casefiles.ts";
import { Metrics } from "../src/actors/metrics.ts";
import type { MetricsState, MetricsReport } from "../src/actors/metrics.ts";
import { METRICS_STATE_KEY } from "../src/actors/metrics.ts";
import type { HotlineDeps } from "../src/deps.ts";
import type {
  ParcelClient,
  ProfileClient,
  SessionClient,
  SlotClient,
} from "../src/deps.ts";
import type { MetricSample, MetricsClient } from "../src/metrics.ts";
import { MetricsRecorder } from "../src/metrics.ts";
import { FlagsService } from "../src/flags.ts";
import type { ToolContext } from "../src/tools.ts";
import { setLogSink } from "../src/log.ts";
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";

// Deterministic, distinct UUIDs for test fixtures: conversation ids must
// look like the real ones the platform sends (fixed now that the backend
// rejects non-UUID ids), so every fixture goes through this.
export function testUuid(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join("-");
}

export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(
      () => fn(),
      () => fn(),
    );
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

interface FakeStorageHost {
  map: Map<string, unknown>;
  alarmAt: number | null;
  failNextSetAlarms: number;
  failNextPuts: number;
}

class FakeStorage {
  private readonly host: FakeStorageHost;

  constructor(host: FakeStorageHost) {
    this.host = host;
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.host.map.has(key) ? (this.host.map.get(key) as T) : undefined;
  }

  async put(key: string, value: unknown): Promise<void> {
    if (this.host.failNextPuts > 0) {
      this.host.failNextPuts -= 1;
      throw new Error("simulated storage put failure");
    }
    this.host.map.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.host.map.delete(key);
  }

  deleteAll(): Promise<void> {
    this.host.map.clear();
    this.host.alarmAt = null;
    return Promise.resolve();
  }

  async setAlarm(when: number): Promise<void> {
    if (this.host.failNextSetAlarms > 0) {
      this.host.failNextSetAlarms -= 1;
      throw new Error("simulated alarm scheduling failure");
    }
    this.host.alarmAt = when;
  }

  async getAlarm(): Promise<number | null> {
    return this.host.alarmAt;
  }

  async deleteAlarm(): Promise<void> {
    this.host.alarmAt = null;
  }
}

function makeCtx(
  host: FakeStorageHost,
  name: string,
): { ctx: ActorContext; storage: FakeStorage } {
  const storage = new FakeStorage(host);
  const ctx = {
    id: name,
    storage,
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    setAlarm: (when: number) => storage.setAlarm(when),
  } as unknown as ActorContext;
  return { ctx, storage };
}

function emptyEnv(): Env {
  return {} as unknown as Env;
}

export interface FakeDepsOptions {
  now?: () => number;
  // What the flags KV read returns (null => defaults). Throw to simulate KV
  // failure; pair with kvReadMs to simulate slowness.
  flagsRead?: () => string | null;
  kvReadMs?: number;
  backgroundFlags?: boolean;
}

export interface FakeDeps extends HotlineDeps {
  // Direct handles for tests:
  alarmAt(slotId: string): number | null;
  deliverAlarm(slotId: string): Promise<void>;
  slotState(slotId: string): SlotState | null;
  parcelState(tracking: string): ParcelState | null;
  profileState(digits: string): ProfileState | null;
  metricsState(): MetricsState | null;
  traceSpans(conversationId: string): TraceSpan[] | null;
  recordCalls(): MetricSample[][]; // each record() call's samples, in order
  // Spec 26 (case files): the CallSession alarm and the object bucket.
  sessionAlarmAt(conversationId: string): number | null;
  deliverSessionAlarm(conversationId: string): Promise<void>;
  sessionState(conversationId: string): SessionState | null;
  putSessionState(conversationId: string, state: SessionState): Promise<void>;
  caseBucket: FakeCaseBucket; // the same bucket the real actor sees
  caseObject(key: string): string | null;
  caseFilePuts(): { key: string; body: string }[]; // each put, in order
  failCaseFilePuts(n: number): void; // make the next n puts reject
  failSessionSetAlarms(conversationId: string, n: number): void; // make the session's next n setAlarm calls reject
  failSessionStatePuts(conversationId: string, n: number): void; // make the session's next n storage.put calls reject
  // Spec 31 (CaseWriter): the ticket's writer actor, reached by CallSession
  // through its CASE_WRITER binding — here the same instance the fakes hold.
  caseWriter(ticketId: string): CaseWriter;
  writerAlarmAt(ticketId: string): number | null;
  deliverWriterAlarm(ticketId: string): Promise<void>;
  writerState(ticketId: string): CaseWriterState | null;
  putWriterState(ticketId: string, state: CaseWriterState): Promise<void>;
  failWriterEnqueues(ticketId: string, n: number): void; // make the writer's next n enqueue stubs reject (RPC failure)
  failWriterSetAlarms(ticketId: string, n: number): void; // make the writer's next n setAlarm calls reject
}

interface SlotEntry {
  host: FakeStorageHost;
  actor: DeliverySlot;
  mutex: Mutex;
}

// The smallest fake that stands in for env.CASE_FILES (a CloudStorageBucket):
// put/get of the case files, with knobs to fail the next N puts or gets, and
// to park puts so a test can run other work while the alarm is mid-wait.
export class FakeCaseBucket {
  puts: { key: string; body: string }[] = [];
  objects = new Map<string, string>();
  failNextPuts = 0;
  failNextGets = 0;
  holdNextPuts = 0;
  heldPuts: {
    resolve: (value: { key: string; etag: string }) => void;
    reject: (err: Error) => void;
    key: string;
    body: string;
  }[] = [];

  async put(key: string, body: string, _options?: unknown): Promise<unknown> {
    if (this.failNextPuts > 0) {
      this.failNextPuts -= 1;
      throw new Error(
        "bucket merlion-parcel-casefiles-a8fbb8bc: simulated put failure",
      );
    }
    if (this.holdNextPuts > 0) {
      this.holdNextPuts -= 1;
      return await new Promise<{ key: string; etag: string }>((resolve, reject) => {
        this.heldPuts.push({ resolve, reject, key, body });
      });
    }
    this.puts.push({ key, body });
    this.objects.set(key, body);
    return { key, etag: "fake" };
  }

  async get(key: string): Promise<{ text(): Promise<string> } | null> {
    if (this.failNextGets > 0) {
      this.failNextGets -= 1;
      throw new Error("bucket get failed");
    }
    const body = this.objects.get(key);
    return body === undefined ? null : { text: () => Promise.resolve(body) };
  }

  // Settle the parked puts as successes (the object lands, like a real put).
  releasePuts(): void {
    const held = this.heldPuts;
    this.heldPuts = [];
    for (const h of held) {
      this.puts.push({ key: h.key, body: h.body });
      this.objects.set(h.key, h.body);
      h.resolve({ key: h.key, etag: "fake" });
    }
  }

  // Settle the parked puts as failures.
  failPuts(): void {
    const held = this.heldPuts;
    this.heldPuts = [];
    for (const h of held) h.reject(new Error("bucket put failed"));
  }
}

export function makeFakeDeps(opts: FakeDepsOptions = {}): FakeDeps {
  const now = opts.now ?? (() => Date.now());

  const hosts = new Map<string, FakeStorageHost>();
  const hostFor = (kind: string, name: string): FakeStorageHost => {
    const key = `${kind}:${name}`;
    let host = hosts.get(key);
    if (host === undefined) {
      host = { map: new Map(), alarmAt: null, failNextSetAlarms: 0, failNextPuts: 0 };
      hosts.set(key, host);
    }
    return host;
  };

  const mutexes = new Map<string, Mutex>();
  const mutexFor = (key: string): Mutex => {
    let m = mutexes.get(key);
    if (m === undefined) {
      m = new Mutex();
      mutexes.set(key, m);
    }
    return m;
  };

  const parcels = new Map<string, { host: FakeStorageHost; actor: Parcel }>();
  const slots = new Map<string, SlotEntry>();
  const profiles = new Map<string, { host: FakeStorageHost; actor: CallerProfile }>();
  const sessions = new Map<
    string,
    { host: FakeStorageHost; actor: CallSession; mutex: Mutex }
  >();
  const writers = new Map<
    string,
    { host: FakeStorageHost; actor: CaseWriter; mutex: Mutex }
  >();
  const writerKnobs = new Map<string, { failEnqueues: number }>();
  const calls: MetricSample[][] = [];
  const caseBucket = new FakeCaseBucket();

  const flagsService = new FlagsService({
    read: () =>
      new Promise<string | null>((resolve, reject) => {
        const deliver = () => {
          if (opts.flagsRead === undefined) {
            resolve(null);
            return;
          }
          try {
            resolve(opts.flagsRead());
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        };
        if (opts.kvReadMs !== undefined) {
          setTimeout(deliver, opts.kvReadMs);
        } else {
          deliver();
        }
      }),
    now,
    background: opts.backgroundFlags ?? false,
  });

  // The ticket's CaseWriter instances and the conversation's CallSession
  // instances reach each other through namespace stubs on `env`, exactly as
  // the platform hands the function its actor bindings: each stub dispatches
  // one method at a time per instance (the Mutex) and is shared with the
  // direct accessors below, so every caller sees one state.
  const writerKnobsFor = (ticketId: string): { failEnqueues: number } => {
    let knob = writerKnobs.get(ticketId);
    if (knob === undefined) {
      knob = { failEnqueues: 0 };
      writerKnobs.set(ticketId, knob);
    }
    return knob;
  };

  const writerEntryFor = (
    ticketId: string,
  ): { host: FakeStorageHost; actor: CaseWriter; mutex: Mutex } => {
    let entry = writers.get(ticketId);
    if (entry === undefined) {
      const host = hostFor("writer", ticketId);
      entry = {
        host,
        mutex: mutexFor(`writer:${ticketId}`),
        // The real actor over a fake env whose CASE_FILES binding is the
        // in-memory bucket and whose CALL_SESSION binding resolves the
        // conversation's CallSession, exactly as the platform passes them.
        actor: new CaseWriter(makeCtx(host, ticketId).ctx, {
          CASE_FILES: caseBucket,
          CALL_SESSION: sessionNamespace,
        } as unknown as Env),
      };
      writers.set(ticketId, entry);
    }
    return entry;
  };

  const writerClientFor = (ticketId: string) => {
    const knob = writerKnobsFor(ticketId);
    return {
      enqueue: (pending: PendingCaseFile) => {
        if (knob.failEnqueues > 0) {
          knob.failEnqueues -= 1;
          return Promise.reject(new Error("simulated CASE_WRITER.enqueue failure"));
        }
        const { actor, mutex } = writerEntryFor(ticketId);
        return mutex.run(() => actor.enqueue(pending));
      },
    };
  };

  const writerNamespace = {
    idFromName: (name: string) => writerClientFor(name),
  } as unknown as ActorNamespace<CaseWriter>;

  const sessionEntryFor = (
    conversationId: string,
  ): { host: FakeStorageHost; actor: CallSession; mutex: Mutex } => {
    let entry = sessions.get(conversationId);
    if (entry === undefined) {
      const host = hostFor("session", conversationId);
      entry = {
        host,
        mutex: mutexFor(`session:${conversationId}`),
        // The real actor over a fake env whose CASE_FILES binding is the
        // in-memory bucket and whose CASE_WRITER binding resolves the
        // ticket's CaseWriter, exactly as the platform passes the bindings.
        actor: new CallSession(makeCtx(host, conversationId).ctx, {
          CASE_FILES: caseBucket,
          CASE_WRITER: writerNamespace,
        } as unknown as Env),
      };
      sessions.set(conversationId, entry);
    }
    return entry;
  };

  const sessionClientFor = (conversationId: string): SessionClient => {
    const { actor, mutex } = sessionEntryFor(conversationId);
    return {
      recordVerifiedParcel: (tracking: string, t: number) =>
        mutex.run(() => actor.recordVerifiedParcel(tracking, t)),
      isVerifiedForParcel: (tracking: string) =>
        mutex.run(() => actor.isVerifiedForParcel(tracking)),
      ensureTicket: (t: number, caseFile: { reason: string; summary: string; trace_url: string }) =>
        mutex.run(() => actor.ensureTicket(t, caseFile)),
      recordSpan: (span: TraceSpan) => mutex.run(() => actor.recordSpan(span)),
      trace: () => mutex.run(() => actor.trace()),
    };
  };

  const sessionNamespace = {
    idFromName: (name: string) => sessionClientFor(name),
  } as unknown as ActorNamespace<CallSession>;

  return {
    now,
    flags: flagsService,

    parcel: (tracking: string): ParcelClient => {
      let entry = parcels.get(tracking);
      if (entry === undefined) {
        const host = hostFor("parcel", tracking);
        entry = { host, actor: new Parcel(makeCtx(host, tracking).ctx, emptyEnv()) };
        parcels.set(tracking, entry);
      }
      const { actor } = entry;
      const mutex = mutexFor(`parcel:${tracking}`);
      return {
        ping: () => actor.ping(),
        verifyPostcode: (postcode: string, t: number) =>
          mutex.run(() => actor.verifyPostcode(postcode, t)),
        getView: () => mutex.run(() => actor.getView()),
        assignSlot: (slotId: string) => mutex.run(() => actor.assignSlot(slotId)),
        addPendingRelease: (slotId: string) =>
          mutex.run(() => actor.addPendingRelease(slotId)),
        clearPendingRelease: (slotId: string) =>
          mutex.run(() => actor.clearPendingRelease(slotId)),
      };
    },

    slot: (slotId: string): SlotClient => {
      let entry = slots.get(slotId);
      if (entry === undefined) {
        const host = hostFor("slot", slotId);
        const actor = new DeliverySlot(makeCtx(host, slotId).ctx, emptyEnv());
        entry = { host, actor, mutex: mutexFor(`slot:${slotId}`) };
        slots.set(slotId, entry);
      }
      const { actor, mutex } = entry;
      return {
        hold: (tracking: string, t: number) =>
          mutex.run(() => actor.hold(tracking, t)),
        confirm: (tracking: string, t: number) =>
          mutex.run(() => actor.confirm(tracking, t)),
        release: (tracking: string) => mutex.run(() => actor.release(tracking)),
        placesLeft: (t: number) => mutex.run(() => actor.placesLeft(t)),
      };
    },

    profile: (digits: string): ProfileClient => {
      let entry = profiles.get(digits);
      if (entry === undefined) {
        const host = hostFor("profile", digits);
        entry = { host, actor: new CallerProfile(makeCtx(host, digits).ctx, emptyEnv()) };
        profiles.set(digits, entry);
      }
      const { actor } = entry;
      const mutex = mutexFor(`profile:${digits}`);
      return {
        touch: (t: number) => mutex.run(() => actor.touch(t)),
        linkVerifiedParcel: (tracking: string, firstName: string) =>
          mutex.run(() => actor.linkVerifiedParcel(tracking, firstName)),
      };
    },

    session: (conversationId: string): SessionClient => sessionClientFor(conversationId),

    // The single "global" Metrics instance, exactly as in production.
    metrics: (() => {
      const host = hostFor("metrics", "global");
      const actor = new Metrics(makeCtx(host, "global").ctx, emptyEnv());
      const mutex = mutexFor("metrics:global");
      const client: MetricsClient = {
        record: (samples: MetricSample[], t: number) => {
          calls.push(samples.map((s) => ({ ...s })));
          return mutex.run(() => actor.record(samples, t));
        },
        snapshot: (t: number): Promise<MetricsReport> => mutex.run(() => actor.snapshot(t)),
      };
      return client;
    })(),

    alarmAt: (slotId: string): number | null => {
      const entry = slots.get(slotId);
      return entry === undefined ? null : entry.host.alarmAt;
    },

    deliverAlarm: async (slotId: string): Promise<void> => {
      const entry = slots.get(slotId);
      if (entry === undefined) return;
      const info: AlarmInfo = { retryCount: 0, isRetry: false };
      await entry.actor.alarm(info);
    },

    slotState: (slotId: string): SlotState | null => {
      const entry = slots.get(slotId);
      if (entry === undefined) return null;
      return (entry.host.map.get(SLOT_STATE_KEY) as SlotState | undefined) ?? null;
    },

    parcelState: (tracking: string): ParcelState | null => {
      const entry = parcels.get(tracking);
      if (entry === undefined) return null;
      return (entry.host.map.get(PARCEL_STATE_KEY) as ParcelState | undefined) ?? null;
    },

    profileState: (digits: string): ProfileState | null => {
      const entry = profiles.get(digits);
      if (entry === undefined) return null;
      return (entry.host.map.get(PROFILE_STATE_KEY) as ProfileState | undefined) ?? null;
    },

    metricsState: (): MetricsState | null => {
      const host = hostFor("metrics", "global");
      return (host.map.get(METRICS_STATE_KEY) as MetricsState | undefined) ?? null;
    },

    // The conversation's recorded spans, oldest first (null when the trace
    // key was never written — trace() itself never creates it).
    traceSpans: (conversationId: string): TraceSpan[] | null => {
      const entry = sessions.get(conversationId);
      if (entry === undefined) return null;
      const stored = entry.host.map.get(TRACE_KEY);
      return stored === undefined ? null : (stored as TraceSpan[]);
    },

    recordCalls: (): MetricSample[][] => calls.map((c) => c.map((s) => ({ ...s }))),

    // Spec 26 (case files): the CallSession alarm and the bucket contents.
    caseBucket,
    sessionAlarmAt: (conversationId: string): number | null => {
      const entry = sessions.get(conversationId);
      return entry === undefined ? null : entry.host.alarmAt;
    },

    deliverSessionAlarm: async (conversationId: string): Promise<void> => {
      const entry = sessions.get(conversationId);
      if (entry === undefined) return;
      const info: AlarmInfo = { retryCount: 0, isRetry: false };
      // Delivered through the instance mutex: an alarm is just another
      // method on the instance, so it holds the same one-call-at-a-time
      // dispatch the RPC methods queue on. A parked dependency wait inside
      // the handler therefore blocks the instance's other calls, as the
      // execution model promises.
      await entry.mutex.run(() => entry.actor.alarm(info));
    },

    sessionState: (conversationId: string): SessionState | null => {
      const entry = sessions.get(conversationId);
      if (entry === undefined) return null;
      return (entry.host.map.get(SESSION_STATE_KEY) as SessionState | undefined) ?? null;
    },

    putSessionState: async (conversationId: string, state: SessionState): Promise<void> => {
      const entry = sessions.get(conversationId);
      if (entry === undefined) return;
      await entry.host.map.set(SESSION_STATE_KEY, state);
    },

    caseObject: (key: string): string | null => caseBucket.objects.get(key) ?? null,

    caseFilePuts: (): { key: string; body: string }[] => caseBucket.puts.map((p) => ({ ...p })),

    failCaseFilePuts: (n: number): void => {
      caseBucket.failNextPuts = n;
    },

    failSessionSetAlarms: (conversationId: string, n: number): void => {
      hostFor("session", conversationId).failNextSetAlarms = n;
    },

    failSessionStatePuts: (conversationId: string, n: number): void => {
      hostFor("session", conversationId).failNextPuts = n;
    },

    // Spec 31 (CaseWriter): the ticket's writer actor, reached by CallSession
    // through its CASE_WRITER binding — here the same instance the fakes hold.
    caseWriter: (ticketId: string): CaseWriter => writerEntryFor(ticketId).actor,

    writerAlarmAt: (ticketId: string): number | null => {
      const entry = writers.get(ticketId);
      return entry === undefined ? null : entry.host.alarmAt;
    },

    deliverWriterAlarm: async (ticketId: string): Promise<void> => {
      const entry = writers.get(ticketId);
      if (entry === undefined) return;
      const info: AlarmInfo = { retryCount: 0, isRetry: false };
      // Delivered through the instance mutex, exactly as the session alarm
      // is: one method at a time per instance.
      await entry.mutex.run(() => entry.actor.alarm(info));
    },

    writerState: (ticketId: string): CaseWriterState | null => {
      const entry = writers.get(ticketId);
      if (entry === undefined) return null;
      return (entry.host.map.get(CASE_WRITER_STATE_KEY) as CaseWriterState | undefined) ?? null;
    },

    putWriterState: async (ticketId: string, state: CaseWriterState): Promise<void> => {
      const entry = writers.get(ticketId);
      if (entry === undefined) return;
      await entry.host.map.set(CASE_WRITER_STATE_KEY, state);
    },

    failWriterEnqueues: (ticketId: string, n: number): void => {
      writerKnobsFor(ticketId).failEnqueues = n;
    },

    failWriterSetAlarms: (ticketId: string, n: number): void => {
      hostFor("writer", ticketId).failNextSetAlarms = n;
    },
  };
}

// Build a context for direct callTool tests.
export function toolCtx(
  deps: HotlineDeps,
  opts: {
    requestId?: string;
    conversationId?: string | null;
    callControlId?: string | null;
    endUserTarget?: string | null;
    metrics?: MetricsRecorder;
  } = {},
): ToolContext {
  return {
    requestId: opts.requestId ?? "req-test",
    conversationId: opts.conversationId === undefined ? null : opts.conversationId,
    callControlId: opts.callControlId === undefined ? null : opts.callControlId,
    endUserTarget: opts.endUserTarget === undefined ? null : opts.endUserTarget,
    deps,
    metrics: opts.metrics ?? new MetricsRecorder(),
    actorMs: 0,
    kvMs: 0,
    depSpans: [],
  };
}

export interface LogCapture {
  lines: Record<string, unknown>[];
  strings: string[];
  restore(): void;
}

export function captureLogs(): LogCapture {
  const lines: Record<string, unknown>[] = [];
  const strings: string[] = [];
  setLogSink((line: string) => {
    strings.push(line);
    lines.push(JSON.parse(line) as Record<string, unknown>);
  });
  return {
    lines,
    strings,
    restore: () => {
      setLogSink((line: string) => {
        console.log(line);
      });
    },
  };
}

// A throwaway Ed25519 signer that mimics Telnyx's webhook signing.
export function makeTestSigner(): {
  publicKeyBase64: string;
  sign(timestampSeconds: number, rawBody: string): string;
} {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const raw = spki.subarray(spki.length - 32);
  return {
    publicKeyBase64: raw.toString("base64"),
    sign: (timestampSeconds: number, rawBody: string): string => {
      const message = Buffer.from(`${timestampSeconds}|${rawBody}`);
      const signature = edSign(null, message, privateKey);
      return signature.toString("base64");
    },
  };
}
