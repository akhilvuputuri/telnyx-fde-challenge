import type { CheckName, CheckResult, Outcome } from "./checks.ts";

export const TICK_MS = 20_000;
export const CHECK_TIMEOUT_MS = 8_000;
export const ALERT_TIMEOUT_MS = 5_000;
export const STALE_MS = 60_000;
export const LOST_ALARM_GRACE_MS = 60_000;
export const DOWN_AFTER = 2;
export const UP_AFTER = 2;
export const MAX_TICKS = 200;
export const MAX_INCIDENTS = 50;
export const DEFAULT_TARGET = "https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com";
export const GLOBAL_NAME = "global";
export const TARGET_ENV = "TARGET";
export const ALERT_URL_ENV = "ALERT_URL";

export type Overall = "up" | "down";

export interface CheckStatus {
  state: Overall;
  consecutive_failures: number;
  consecutive_passes: number;
  last_outcome: Outcome | null;
  last_reason: string | null;
  last_latency_ms: number | null;
  last_http_status: number | null;
}

export interface TickRecord {
  at: number;
  checks: CheckResult[];
}

export interface Incident {
  check: CheckName;
  started: number;
  ended: number | null;
  reason: string | null;
  alert_sent: boolean;
  recovery_alert_sent: boolean | null;
}

export interface WatchState {
  version: 1;
  armed: boolean;
  started_at: number | null;
  last_tick_at: number | null;
  checks: Record<CheckName, CheckStatus>;
  ticks: TickRecord[];
  incidents: Incident[];
}

export interface StateChange {
  check: CheckName;
  change: "down" | "up";
  at: number;
  reason: string | null;
  incident: Incident | null;
}

export function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function freshCheck(): CheckStatus {
  return {
    state: "up",
    consecutive_failures: 0,
    consecutive_passes: 0,
    last_outcome: null,
    last_reason: null,
    last_latency_ms: null,
    last_http_status: null,
  };
}

export function initState(): WatchState {
  const checks = {} as Record<CheckName, CheckStatus>;
  const names: CheckName[] = ["deep", "auth", "webhook", "errors"];
  for (const name of names) {
    checks[name] = freshCheck();
  }
  return {
    version: 1,
    armed: false,
    started_at: null,
    last_tick_at: null,
    checks,
    ticks: [],
    incidents: [],
  };
}

function updateCheck(
  current: CheckStatus,
  outcome: Outcome,
): { next: CheckStatus; change: "down" | "up" | null } {
  const next: CheckStatus = { ...current };
  if (outcome === "pass") {
    next.consecutive_failures = 0;
    next.consecutive_passes = current.consecutive_passes + 1;
    if (current.state === "down" && next.consecutive_passes >= UP_AFTER) {
      next.state = "up";
      return { next, change: "up" };
    }
    return { next, change: null };
  }
  if (outcome === "fail") {
    next.consecutive_passes = 0;
    next.consecutive_failures = current.consecutive_failures + 1;
    if (current.state === "up" && next.consecutive_failures >= DOWN_AFTER) {
      next.state = "down";
      return { next, change: "down" };
    }
    return { next, change: null };
  }
  return { next: current, change: null };
}

function capIncidents(list: Incident[]): Incident[] {
  let out = list;
  while (out.length > MAX_INCIDENTS) {
    const closedIdx = out.findIndex((i) => i.ended !== null);
    const dropAt = closedIdx >= 0 ? closedIdx : 0;
    out = out.slice(0, dropAt).concat(out.slice(dropAt + 1));
  }
  return out;
}

export function applyTick(
  state: WatchState,
  tick: TickRecord,
): { state: WatchState; changes: StateChange[] } {
  const checks = { ...state.checks };
  const incidents = [...state.incidents];
  const changes: StateChange[] = [];
  for (const checkResult of tick.checks) {
    const current = checks[checkResult.name];
    if (current === undefined) continue;
    const { next: candidate, change } = updateCheck(current, checkResult.outcome);
    const next: CheckStatus = {
      ...candidate,
      last_outcome: checkResult.outcome,
      last_reason: checkResult.reason,
      last_latency_ms: checkResult.latency_ms,
      last_http_status: checkResult.http_status,
    };
    checks[checkResult.name] = next;
    if (change === null) continue;
    if (change === "down") {
      const incident: Incident = {
        check: checkResult.name,
        started: tick.at,
        ended: null,
        reason: checkResult.reason,
        alert_sent: false,
        recovery_alert_sent: null,
      };
      incidents.push(incident);
      changes.push({
        check: checkResult.name,
        change,
        at: tick.at,
        reason: checkResult.reason,
        incident,
      });
    } else if (change === "up") {
      let closed: Incident | null = null;
      for (let i = incidents.length - 1; i >= 0; i--) {
        const candidate = incidents[i];
        if (candidate.check === checkResult.name && candidate.ended === null) {
          const copy: Incident = { ...candidate, ended: tick.at };
          incidents[i] = copy;
          closed = copy;
          break;
        }
      }
      changes.push({
        check: checkResult.name,
        change,
        at: tick.at,
        reason: checkResult.reason,
        incident: closed,
      });
    }
  }
  const ticks = [...state.ticks, tick].slice(-MAX_TICKS);
  return {
    state: {
      ...state,
      checks,
      incidents: capIncidents(incidents),
      ticks,
      last_tick_at: tick.at,
    },
    changes,
  };
}

export interface IncidentView {
  check: CheckName;
  started: string;
  started_ms: number;
  ended: string | null;
  ended_ms: number | null;
  duration_ms: number | null;
  reason: string | null;
  alert_sent: boolean;
  recovery_alert_sent: boolean | null;
}

export interface StatusPayload {
  overall: Overall;
  armed: boolean;
  stale: boolean;
  age_ms: number | null;
  target: string;
  started_at: string | null;
  last_tick_at: string | null;
  next_tick_at: string | null;
  checks: Record<CheckName, CheckStatus>;
  open_incidents: CheckName[];
  incidents: IncidentView[];
}

export function buildStatus(
  state: WatchState,
  opts: { now: number; target: string; alarmAt: number | null },
): StatusPayload {
  let anyDown = false;
  for (const check of Object.values(state.checks)) {
    if (check.state === "down") {
      anyDown = true;
      break;
    }
  }
  const ageMs = state.last_tick_at === null ? null : opts.now - state.last_tick_at;
  const stale = ageMs === null || ageMs > STALE_MS;
  const views = state.incidents
    .map((incident): IncidentView => ({
      check: incident.check,
      started: isoOrNull(incident.started) ?? "",
      started_ms: incident.started,
      ended: isoOrNull(incident.ended),
      ended_ms: incident.ended,
      duration_ms: incident.ended === null ? null : incident.ended - incident.started,
      reason: incident.reason,
      alert_sent: incident.alert_sent,
      recovery_alert_sent: incident.recovery_alert_sent,
    }))
    .reverse();
  const openIncidents = state.incidents
    .filter((incident) => incident.ended === null)
    .map((incident) => incident.check);
  return {
    overall: anyDown ? "down" : "up",
    armed: state.armed,
    stale,
    age_ms: ageMs,
    target: opts.target,
    started_at: isoOrNull(state.started_at),
    last_tick_at: isoOrNull(state.last_tick_at),
    next_tick_at: isoOrNull(opts.alarmAt),
    checks: state.checks,
    open_incidents: openIncidents,
    incidents: views,
  };
}

export function statusHttpStatus(payload: StatusPayload): number {
  return payload.overall === "up" && !payload.stale ? 200 : 503;
}
