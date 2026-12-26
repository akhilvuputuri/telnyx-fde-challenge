export type Level = "info" | "error";

export interface LogFields {
  [key: string]: unknown;
}

export type LogSink = (line: string) => void;

let sink: LogSink = (line: string) => {
  console.log(line);
};

export function setLogSink(newSink: LogSink): void {
  sink = newSink;
}

export function logLine(level: Level, event: string, fields: LogFields = {}): void {
  sink(
    JSON.stringify({
      ts: new Date().toISOString(),
      level,
      event,
      ...fields,
    }),
  );
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
