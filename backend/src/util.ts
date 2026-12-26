// Small shared helpers: timeouts, phone masking, digit extraction.

export type RaceOutcome<T> =
  | { ok: true; timedOut: false; value: T }
  | { ok: false; timedOut: boolean; error?: string }

// Race a promise against a deadline. Never rejects; errors are captured.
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

// Keep only digits, e.g. "+65 9123 4501" -> "6591234501".
export function digitsOnly(input: string): string {
  return input.replace(/\D+/g, "");
}

// Mask a phone number down to its last 4 digits for logs.
export function maskPhone(digits: string): string {
  if (digits.length === 0) return "";
  const last4 = digits.slice(-4);
  if (digits.length <= 4) return "*".repeat(digits.length);
  return "*".repeat(digits.length - 4) + last4;
}
