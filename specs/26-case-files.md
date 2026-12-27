# Spec 26: a case file in object storage for every ticket

Stretch goals: object storage, actor alarms. A ticket today is only an id: the colleague who picks it up has nothing to read.
Docs: https://developers.telnyx.com/docs/cloud-storage/bindings.md and `.../bindings/reference.md`.
The private bucket `merlion-parcel-casefiles-a8fbb8bc` exists in `ap-southeast-1` (anonymous access returns 403).
1. `backend/telnyx.toml`: `[storage.cloudstorage.CASE_FILES]` with that bucket and region.
2. Outbox in `CallSession`: `ensureTicket` also stores the pending case file in the same write that stores the ticket
   id, then sets an alarm for now. The alarm writes `cases/<ticket_id>.json` and clears the pending entry. A failure keeps it and
   retries with backoff (5 s, 30 s, 2 min, then every 10 min, at most 24 h, then logged as given up). The caller never waits
   for storage, and a storage outage never fails a ticket. Repeating the call for the same conversation neither creates a
   second ticket nor rewrites a stored file.
   The alarm needs the bucket from `this.env`. The docs show bindings only in function code, so say in the README that this
   was unproven when written; the reviewer tests it live.
3. File: ticket id, created_at, conversation id, reason, summary, tracking number if this conversation verified one, trace
   URL. Why object storage: written once, read by people, kept after the call state is gone. It is not queried or updated.
4. `GET /cases/<ticket_id>` on the backend with the same bearer token as `/mcp` (constant-time check): 200 with the file, 401, 400 for a
   malformed id, 404, 503 when storage fails.
5. A `storage` span on success and on failure (spec 25), without content.
6. Fakes and tests: success, failure then success on retry, give up, no double write, every route status. README and docs.
Do not ship. Commits: outbox and alarm, route, docs, each with its tests.
