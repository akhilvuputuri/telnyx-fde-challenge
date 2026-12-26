# Spec 11: review fixes for the backend

Fix each item in `backend/`, with a test that fails before the fix and passes after it.

1. **Kill switch fails open.** `flagsFor()` in `tools.ts` waits 700 ms; KV takes about 1 s, so on a cold
   container `hold_slot` and `confirm_reschedule` run on default flags (enabled) even when
   `reschedule_enabled` is false. On the tool path wait up to 3 s, and if the flags still cannot be read
   refuse with `reason:"flags_unavailable"`. A stale cached value may be used. Keep 700 ms on the webhook.
2. **Unoffered slots are accepted.** `checkSlotArgument` accepts any well-formed id, including Sundays and
   dates months away. Accept only ids in `upcomingSlots(now, region)`; otherwise `reason:"invalid_slot"`.
3. **A booked parcel can take a second place.** `applyHold` lets a parcel already in `bookings` take a hold
   too. Return ok with `already_booked: true` and no hold.
4. **Verified but not recorded.** `verify_caller` returns `verified:"yes"` when recording it in
   `CallSession` failed or there is no conversation id, after which every other tool refuses. Return
   `ok:false` with `internal_error` or `no_conversation` instead.
5. **Lock never resets.** After the 15 minutes pass, `failed_verifications` is still 5, so one more mistake
   locks again. Start a fresh count once a lock has expired.
6. **Old place can leak.** If `DeliverySlot.release` fails after `assignSlot`, a retry returns "already
   scheduled" and the old place is never freed. Keep a pending release on the parcel and retry it on the
   next `confirm_reschedule` or `get_parcel_status`.
7. **Seed data goes stale.** `seed.ts` hard-codes slot dates, and those bookings do not count towards
   capacity. Make every seed `slot_id` null and adjust the wording ("not scheduled yet").
8. **Slot listing is slow.** `list_delivery_slots` queries slots one by one; a first use costs about 600 ms
   each. Query in parallel.
9. **Health check proves too little.** `mcpToolsListCheck` never sends a request. Send a real JSON-RPC
   `tools/list` through `handleMcpPost` in process and check the six names.
10. **Phone numbers in seed.** They could belong to real people. Remove them. Instead `CallerProfile`
    remembers the last parcel verified from that phone (`linkVerifiedParcel(tracking, first_name)`), and the
    webhook takes `caller_known`, `first_name` and `open_tracking_number` from the profile. `verify_caller`
    links it when `params._meta.telnyx_end_user_target` is present, and skips it silently when not.

Then: `npm test`, `npx tsc --noEmit`, `telnyx-edge ship`, check the live URL, and add a "Review fixes" section
to `backend/FINDINGS.md` with real output. Parcel actors already seeded with the old data keep it: say how
you handled that (bumping the state key is fine; nothing real is stored yet).
