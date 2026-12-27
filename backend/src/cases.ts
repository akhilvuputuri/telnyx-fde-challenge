// GET /cases/<ticket_id> (spec 26): the colleague's read side of the case
// files. Same bearer token as POST /mcp, compared in constant time; a
// malformed ticket id is answered 400 without touching the bucket; a ticket
// whose object is not stored answers 404; a failing read answers 503. The
// route is read-only: it never writes, to the bucket or to an actor — the
// storage spans for these files are written by the CallSession alarm, which
// knows the conversation (a 404 or a failing read has no conversation to
// record against).

import type { AuthResult } from "./auth.ts";
import { caseFileKey, isTicketId } from "./casefiles.ts";
import { errorMessage, logLine } from "./log.ts";

export interface CaseGetOutcome {
  status: 200 | 400 | 401 | 404 | 503;
  body: unknown;
  reason: string;
}

export async function handleCaseGet(
  rawTicketId: string,
  auth: AuthResult,
  env: Env,
  requestId: string,
): Promise<CaseGetOutcome> {
  if (!auth.ok) {
    return {
      status: auth.reason === "mcp_token_not_configured" ? 503 : 401,
      body: { error: auth.reason },
      reason: auth.reason,
    };
  }
  if (!isTicketId(rawTicketId)) {
    return {
      status: 400,
      body: { error: "invalid ticket id" },
      reason: "invalid_ticket_id",
    };
  }
  const key = caseFileKey(rawTicketId);
  try {
    const obj = await env.CASE_FILES.get(key);
    if (obj === null) {
      return { status: 404, body: { error: "not found" }, reason: "unknown_ticket" };
    }
    // A body-less object (no text reader) only comes back from a conditional
    // read, which this route never uses; treat it as an unreadable object.
    if (!("text" in obj)) {
      return {
        status: 503,
        body: { error: "case file unavailable" },
        reason: "unreadable_object",
      };
    }
    const text = await obj.text();
    let file: unknown;
    try {
      file = JSON.parse(text);
    } catch (err) {
      // A stored object we cannot hand over is a storage-level failure.
      logLine("error", "case_file_read", {
        request_id: requestId,
        reason: "unreadable_object",
        outcome: "error",
        duration_ms: 0,
        error: errorMessage(err),
      });
      return {
        status: 503,
        body: { error: "case file unavailable" },
        reason: "unreadable_object",
      };
    }
    return { status: 200, body: file, reason: "ok" };
  } catch (err) {
    return {
      status: 503,
      body: { error: "case file unavailable" },
      reason: errorMessage(err),
    };
  }
}
