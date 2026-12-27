# Spec 30: corrections to spec 26 from review (backend/ only)

Each with a test that fails first. New commits; do not rewrite the earlier ones.
1. **Lost update.** `alarm()` loads the session, waits for object storage, then writes `{...state, pending_case_file: ...}` from the copy it
   loaded before the wait. If a `recordVerifiedParcel` lands during the wait, the alarm erases it, although the comment
   says the alarm can never disturb verification. Read the state again after the storage call and change only the pending entry,
   and only if it still belongs to the same ticket. Test: verification recorded while a fake bucket `put` is pending survives,
   on success, on retry and on give up. Say in the comment whether the platform documents that methods of one actor can interleave
   during a wait (https://developers.telnyx.com/docs/edge-compute/stateful-actors.md and its pages); do not guess.
2. **The span's `reason` is the raw storage error**, and the trace page is public. Use a fixed code, `storage_error`. The
   message stays in the log line only. Test with an error text that contains the bucket name.
3. **A failed `setAlarm` strands the file.** The ticket is stored, nothing retries, and a repeated call returns early. When a repeated
   `ensureTicket` finds its case file still pending, and no alarm set, it sets the alarm again.
Correct the README where needed. Do not ship.
