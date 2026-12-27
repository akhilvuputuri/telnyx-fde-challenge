# Spec 31: slow storage must not hold up the call (backend/ only)

Measured live after specs 26 and 30, 27 December 2026, four tickets:

| | ticket 1 | 2 | 3 | 4 |
|---|---|---|---|---|
| object storage `put` in the `CallSession` alarm | 3,445 ms | 1,933 | 1,924 | 1,919 |
| next tool call of the same conversation | 3,379 ms | 1,751 | 1,743 | 1,741 |

Before the change `create_escalation_ticket` took 77 ms on the server. An actor runs one method at a time, an alarm included, so
everything the caller does next queues behind the upload, and the tool's own span write waits its full 250 ms. The slow work is in the wrong actor;
a shorter timeout would only hide that.
1. New actor `CaseWriter` (type `CaseWriter`, binding `CASE_WRITER`), one instance per ticket id. `enqueue(entry)` stores the entry
   and sets its alarm, idempotent for the same ticket, and returns at once. Its alarm does the `put`, retries, gives up, and logs: move
   that code out of `CallSession`, do not copy it. After success it keeps only a small "stored" marker, not the caller's text.
2. `CallSession` keeps the outbox: ticket and pending entry in one write, alarm for now. Its alarm only hands the entry to
   `CaseWriter.enqueue` and clears it when that is acknowledged; if not, it retries with the same backoff. Re-arming stays.
3. `CaseWriter` reports the `storage` span through `CallSession.recordSpan`; losing a span never causes a second write.
4. Tests: while a fake `put` hangs, `isVerifiedForParcel` and a repeated `ensureTicket` on the session answer; crash between acknowledge and clear
   gives one object; every earlier case (retry, give up, no double write, no content in spans) still holds.
5. README: the table above, the cause, and why there are two actors. If the docs forbid an actor calling another actor through `this.env`, stop and say so.
Several small commits. Do not ship.
