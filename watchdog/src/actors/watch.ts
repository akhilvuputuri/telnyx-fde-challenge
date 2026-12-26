import { StatefulActor } from "@telnyx/edge-runtime";
import type { AlarmInfo } from "@telnyx/edge-runtime";
import { runChecks } from "../checks.ts";
import type { CheckResult, FetchLike } from "../checks.ts";
import { sendAlert } from "../alerts.ts";
import type { AlertResult } from "../alerts.ts";
import { applyTick } from "../state.ts";
import type { StateChange, StatusPayload, WatchState } from "../state.ts";
import {
  ALERT_TIMEOUT_MS,
  ALERT_URL_ENV,
  CHECK_TIMEOUT_MS,
  DEFAULT_TARGET,
  LOST_ALARM_GRACE_MS,
  TICK_MS,
  TARGET_ENV,
  buildStatus,
  initState,
  isoOrNull,
} from "../state.ts";
import { logLine, errorMessage } from "../log.ts";

export const STATE_KEY = "state/v1";

export interface StartResult {
  armed: boolean;
  already_armed: boolean;
  recovered_lost_alarm: boolean;
  target: string;
}

export interface WatchHooks {
  FETCH?: FetchLike;
  NOW?: () => number;
  TARGET?: string;
  ALERT_URL?: string;
}

interface TickSummaryEntry {
  name: string;
  outcome: string;
  status: number | null;
  latency_ms: number;
}

export class Watch extends StatefulActor {
  private hooks(): WatchHooks {
    return this.env as unknown as WatchHooks;
  }

  private now(): number {
    return this.hooks().NOW?.() ?? Date.now();
  }

  private target(): string {
    return this.hooks().TARGET ?? process.env[TARGET_ENV] ?? DEFAULT_TARGET;
  }

  private alertUrl(): string | null {
    return this.hooks().ALERT_URL ?? process.env[ALERT_URL_ENV] ?? null;
  }

  private fetchFn(): FetchLike {
    const hook = this.hooks().FETCH;
    if (hook !== undefined) return hook;
    return (url, init) => fetch(url, init);
  }

  private async load(): Promise<WatchState> {
    const stored = await this.ctx.storage.get<WatchState>(STATE_KEY);
    if (stored !== undefined && stored !== null) return stored;
    return initState();
  }

  async start(): Promise<StartResult> {
    const t0 = this.now();
    const state = await this.load();
    const target = this.target();
    const alarmAt = await this.ctx.storage.getAlarm();
    const running = alarmAt !== null && alarmAt >= t0 - LOST_ALARM_GRACE_MS;
    if (running) {
      if (!state.armed) {
        await this.ctx.storage.put(STATE_KEY, { ...state, armed: true, started_at: state.started_at ?? t0 });
      }
      logLine("info", "start", {
        request_id: null,
        trace_id: null,
        armed: true,
        already_armed: true,
        duration_ms: this.now() - t0,
      });
      return { armed: true, already_armed: true, recovered_lost_alarm: false, target };
    }
    const recoveredLostAlarm = state.armed;
    const next: WatchState = { ...state, armed: true, started_at: state.started_at ?? t0 };
    await this.ctx.storage.put(STATE_KEY, next);
    await this.ctx.storage.setAlarm(t0 + TICK_MS);
    const fields = {
      request_id: null,
      trace_id: null,
      armed: true,
      already_armed: false,
      recovered_lost_alarm: recoveredLostAlarm,
      old_alarm_at: alarmAt,
      next_tick_at: isoOrNull(t0 + TICK_MS),
      duration_ms: this.now() - t0,
    };
    if (recoveredLostAlarm) {
      logLine("error", "rearmed_lost_alarm", fields);
    } else {
      logLine("info", "start", fields);
    }
    return { armed: true, already_armed: false, recovered_lost_alarm: recoveredLostAlarm, target };
  }

  async status(): Promise<StatusPayload> {
    const t0 = this.now();
    const state = await this.load();
    const alarmAt = await this.ctx.storage.getAlarm();
    const payload = buildStatus(state, { now: this.now(), target: this.target(), alarmAt });
    logLine("info", "status", {
      request_id: null,
      trace_id: null,
      overall: payload.overall,
      stale: payload.stale,
      duration_ms: this.now() - t0,
    });
    return payload;
  }

  alarm(info: AlarmInfo): Promise<void> {
    return this.tickTurn(info);
  }

  private async rearm(t0: number): Promise<void> {
    try {
      await this.ctx.storage.setAlarm(t0 + TICK_MS);
    } catch (err) {
      logLine("error", "rearm_error", {
        request_id: null,
        trace_id: null,
        error: errorMessage(err),
      });
    }
  }

  private async alertFor(changes: StateChange[]): Promise<void> {
    const alertUrl = this.alertUrl();
    const alerts = changes.map(async (change): Promise<void> => {
      const started = this.now();
      let result: AlertResult;
      if (alertUrl === null) {
        result = { alert_sent: false, attempts: 0, http_status: null, error: null };
      } else {
        result = await sendAlert({
          url: alertUrl,
          payload: {
            watchdog: "parcel-watchdog",
            event: "state_change",
            check: change.check,
            change: change.change,
            reason: change.reason,
            at: isoOrNull(change.at),
          },
          fetchFn: this.fetchFn(),
          now: () => this.now(),
          timeoutMs: ALERT_TIMEOUT_MS,
          retries: 1,
        });
      }
      const incident = change.incident;
      if (incident !== null) {
        if (change.change === "down") {
          incident.alert_sent = result.alert_sent;
        } else {
          incident.recovery_alert_sent = result.alert_sent;
        }
      }
      logLine("error", "alert", {
        request_id: null,
        trace_id: null,
        check: change.check,
        change: change.change,
        reason: change.reason,
        alert_url_set: alertUrl !== null,
        alert_sent: result.alert_sent,
        attempts: result.attempts,
        http_status: result.http_status,
        error: result.error,
        duration_ms: this.now() - started,
      });
    });
    await Promise.all(alerts);
  }

  private async tickTurn(info: AlarmInfo): Promise<void> {
    const t0 = this.now();
    await this.rearm(t0);
    let tickError: string | null = null;
    let summary: TickSummaryEntry[] = [];
    let changeCount = 0;
    try {
      const state = await this.load();
      const results = await runChecks({
        target: this.target(),
        fetchFn: this.fetchFn(),
        now: () => this.now(),
        timeoutMs: CHECK_TIMEOUT_MS,
      });
      summary = results.map((checkResult: CheckResult): TickSummaryEntry => ({
        name: checkResult.name,
        outcome: checkResult.outcome,
        status: checkResult.http_status,
        latency_ms: checkResult.latency_ms,
      }));
      const applied = applyTick(state, { at: t0, checks: results });
      changeCount = applied.changes.length;
      if (applied.changes.length > 0) {
        await this.alertFor(applied.changes);
      }
      await this.ctx.storage.put(STATE_KEY, applied.state);
    } catch (err) {
      tickError = errorMessage(err);
    }
    logLine(tickError === null ? "info" : "error", "tick", {
      request_id: null,
      trace_id: null,
      retry: info.isRetry,
      outcome: tickError === null ? "ok" : "error",
      error: tickError,
      changes: changeCount,
      checks: summary,
      duration_ms: this.now() - t0,
    });
  }
}
