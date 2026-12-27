// Hand-written: this function ships no actor class, so `telnyx-edge types`
// (which names the owner class) does not apply. The stub type in src/trace.ts
// exposes only trace(), so this function has no way to write.
import type { CallTraceNamespace } from "./src/trace";

declare global {
  interface Env {
    CALL_TRACE: CallTraceNamespace;
  }
}

export {};
