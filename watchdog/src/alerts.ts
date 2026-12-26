import { withTimeout } from "./util.ts";
import type { FetchLike } from "./checks.ts";

export interface AlertResult {
  alert_sent: boolean;
  attempts: number;
  http_status: number | null;
  error: string | null;
}

export interface SendAlertOpts {
  url: string;
  payload: Record<string, unknown>;
  fetchFn: FetchLike;
  now: () => number;
  timeoutMs: number;
  retries: number;
}

export async function sendAlert(opts: SendAlertOpts): Promise<AlertResult> {
  try {
    const body = JSON.stringify(opts.payload);
    const attemptsAllowed = opts.retries + 1;
    let httpStatus: number | null = null;
    let lastError: string | null = null;
    for (let attempt = 1; attempt <= attemptsAllowed; attempt++) {
      const raced = await withTimeout(
        opts.fetchFn(opts.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        opts.timeoutMs,
      );
      if (raced.ok) {
        httpStatus = raced.value.status;
        if (raced.value.status >= 200 && raced.value.status < 300) {
          return { alert_sent: true, attempts: attempt, http_status: raced.value.status, error: null };
        }
        lastError = `http_${raced.value.status}`;
      } else if (raced.timedOut) {
        lastError = "timeout";
      } else {
        lastError = raced.error ?? "network_error";
      }
    }
    return { alert_sent: false, attempts: attemptsAllowed, http_status: httpStatus, error: lastError };
  } catch (err) {
    return {
      alert_sent: false,
      attempts: opts.retries + 1,
      http_status: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
