export type RaceOutcome<T> =
  | { ok: true; timedOut: false; value: T }
  | { ok: false; timedOut: boolean; error?: string };

export function withTimeout<T>(
  p: Promise<T>,
  ms: number,
): Promise<RaceOutcome<T>> {
  return new Promise<RaceOutcome<T>>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, timedOut: true });
    }, ms);
    p.then(
      (value: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: true, timedOut: false, value });
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ok: false,
          timedOut: false,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    );
  });
}
