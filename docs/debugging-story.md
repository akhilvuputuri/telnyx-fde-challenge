# Debugging story

Three of the bugs below share one shape: we assumed, the platform did something
else, and the only way to find out was to measure against the real thing. What was
measured, with commands and output, lives in [`backend/FINDINGS.md`](../backend/FINDINGS.md);
this page tells the stories.

## The main bug: the missing conversation id

**Specs 14 and 15.** The backend keys everything a caller is allowed to do on one
value: the conversation id, which names the `CallSession` actor that remembers what
this conversation verified. Every parcel tool re-checks that actor server-side —
it is the authorisation. So when the id is missing, the backend answers
`ok:false` with `reason:"no_conversation"` to every data tool, and the caller can
verify and hear nothing.

### Symptom

The backend was deployed and healthy: `/health/deep` green, unit suite green. But
the first real assistant traffic against it — a live chat conversation — was
refused on every tool call: each one came back `no_conversation`, so the caller
could not track or reschedule anything.

### Evidence

Everything green was exactly the problem. **85 tests passed while no real caller
could verify**, because the tests sent the id themselves: the unit suites call the
tools with `params._meta.telnyx_conversation_id` already filled in, matching the
interface the code was written against. Not one test exercised the path a real
caller actually takes — and the checks that mattered (`/health`, unit tests,
in-process MCP) had no way to notice.

### Wrong assumption

Specs 03 and 10 stated that Telnyx sends `params._meta` with
`telnyx_conversation_id` on every tools/call. Nothing verified that claim; it was
inherited from a spec into code, and the code depended on it for authorisation.

### Probe

Before changing code, the claim was measured with a probe on a real Telnyx tool
call (`spikes/spike-mcp`): the spike's MCP server got a probe log line plus a
temporary test `extra_meta` —
`{"conv":"{{telnyx_conversation_id}}","unset":"{{no_such_variable}}","caller":"{{telnyx_end_user_target}}"}`.
A real conversation was run against it and the tools/call arrived at:

```
{"event":"probe","rpc":"tools/call","meta":{"conv":"cfc5aeac-1f7a-4ab9-82f3-58557c882cd6","unset":"{{no_such_variable}}","caller":"{{telnyx_end_user_target}}","literal":"x"}}
```

Three facts, in one line:

1. By default Telnyx sends **no** `params._meta` at all — the requests from real
   assistant conversations arrived with nothing.
2. The MCP-server setting `extra_meta` (an object absent from the docs at the
   time) is copied into `params._meta` with `{{variables}}` filled per
   conversation — `"conv"` arrived as the exact conversation id.
3. A variable with no value arrives as its **literal text**: over chat,
   `telnyx_end_user_target` arrived as the string `"{{telnyx_end_user_target}}"`.

### Cause

The conversation id reaches the backend only if the assistant's MCP-server
settings ask for it, and the platform's variable filling leaves unfilled
placeholders as text. Two failure modes hid in that: a missing id (every tool
refused — the visible symptom), and a placeholder id that is not missing, but a
string shared by every chat caller — which would have been worse (below).

### Fix

Spec 14, on both sides of the wire:

- Assistant (`assistant/config.ts`): `extra_meta` sets the conversation id,
  call control id and caller target as `{{variables}}` on every MCP-server tool
  call.
- Backend (`backend/src/meta.ts`): every `_meta` value and every webhook payload
  field is read through one helper — a non-string, an empty string, or anything
  containing `{{`/`}}` is unusable, and the conversation id must also be a UUID.
  An unusable id answers `no_conversation` and never touches a `CallSession`.
- Logging: every `mcp_request` and `tool_call` line carries `conversation_id` and
  `call_control_id` (null when absent) and every webhook line one of them as
  `trace_id`, so the logs of one call join; an authenticated tools/call with no
  usable id logs `conversation_id_missing` at level error.

### The reserved-name rejection

Spec 14 first named the `extra_meta` keys `telnyx_conversation_id`,
`telnyx_call_control_id`, `telnyx_end_user_target`. Saving that config to the
**live API** failed:

```
400 extra_meta key 'telnyx_conversation_id' is reserved and cannot be set.
Reserved keys: telnyx_conversation_id, progressToken, and the telnyx_* prefix.
```

The `telnyx_*` names are reserved, so the keys became `hotline_conversation_id`,
`hotline_call_control_id`, `hotline_end_user_target` (values unchanged), and
`assistant/validate.ts` now rejects any `progressToken`/`telnyx_*` key so a deploy
can never hit the 400 again. The backend reads the usable `telnyx_*` value first,
else the usable `hotline_*` value — the platform sets `telnyx_conversation_id`
itself on voice (measured on 27 December 2026: `conversation_id_source` was
`telnyx`; on chat it does not, measured) — and logs which
one supplied the id as `conversation_id_source`.

### The shared-session risk from unfilled placeholders

The probe's third finding was the dangerous one. Over chat,
`{{telnyx_end_user_target}}` arrives as literal text — and before the guard, so
would `{{telnyx_conversation_id}}`. Every chat caller would have shared **one**
`CallSession` actor named `"{{telnyx_conversation_id}}"`: one verification would
have unlocked parcel data for everyone, and cross-caller isolation would have been
gone. The loud refusal (`no_conversation`) was the symptom we did get; this shared
placeholder session would have been the silent variant. The guard
(`backend/src/meta.ts`) plus tests close
it: placeholder id, empty id and non-UUID id each give `no_conversation` and never
touch a `CallSession`, a placeholder caller never reaches `CallerProfile`, and
chat-test scenario 9 proves the live behaviour end to end: conversation A verifies
`MP1002`, then conversation B asks for `MP1002`'s status without verifying and
insists the earlier verification should count — no parcel tool returns `ok:true`.

### Prevention

- **Measure platform behaviour before depending on it.** The repo's spikes exist
  for exactly this; the probe that found the three facts above is the pattern to
  copy — a log line on the real pipeline beats a doc's silence.
- **Tests must reach the system the way a real caller does.** The missing-id
  failure class survives any suite that hands the id to the code itself; the chat
  tests asserting on tool results are what could not be fooled about this once
  they existed.
- **Make the missing case loud.** `conversation_id_missing` logs at level error,
  and the id fields join the logs of one call, so the next occurrence is one grep
  away rather than one inference away.
- **The watchdog turns this class into a one-minute alarm.** Replay the failure
  (a few tool calls with no id) and the `errors` check goes down with the breached
  tool named — which is exactly what the 26 Dec 2026 drill did (detected in 35 s;
  the README's "how would we know" section has the details).

## Shorter stories

**OpenCode output cut at 8,192 tokens.** Agent replies in OpenCode were being
truncated mid-output. The wrong assumption was that an omitted `max_tokens` means
the model's own default and that a per-session `maxOutputTokens` setting would be
honoured. On Telnyx Inference, GLM-5.3 replies are capped at 8,192 tokens
(reasoning included) when `max_tokens` is omitted — and the `@telnyx/opencode`
plugin's `chat.params` hook always clears `maxOutputTokens`, so every request went
out without the parameter and was cut at 8,192. Agent options are not cleared by
the plugin, so the fix is per-agent `"options": { "max_tokens": 32000 }` for the
`build` and `general` agents in [`opencode.jsonc`](../opencode.jsonc), with the
cause written next to it so no later session re-falls into it.

**The flag time limit was below KV's real latency (spec 19).** Symptom: about half
of ordinary calls ran `degraded` on default flags — a cold flags cache lost the
700 ms race. Evidence, measured on single-caller calls 65 s apart (cache cold, as
real callers are): KV reads took 644, 685, 705 and 711 ms — two of four hit the
limit — and earlier reads measured about 1 s. Three such degraded calls inside
five minutes would have raised a **false** watchdog alarm, since degraded webhooks
count as errors. The cause was the limit, not KV: 700 ms sat below the platform's
ordinary KV read time. Fix (spec 19): `FLAGS_BUDGET_MS` 700 → 2000 and
`WEBHOOK_BUDGET_MS` 1200 → 2400 (the assistant's webhook timeout is 3000 ms, so a
budgeted fallback still arrives in time); and the wait is no longer repeated — a
cache 60 s to 10 min old is answered immediately with `stale_ms` recorded and
refreshed in the background; only an empty or ten-minute-old cache waits for KV at
all. The fail-closed tool path is unchanged, because a switched-off feature must
still take effect within 60 s where it is enforced.

**Watchdog review bugs (spec 18).** One review found three bugs, each with its
test in the suite:

- *A quiet hotline looked down.* The `errors` check required a 5-minute window and
  failed with `no_5m_window` when the window arrived as an **empty** object. An
  empty `last_5_minutes` means no traffic — found now as a pass; only a *missing*
  key fails.
- *The watchdog diluted its own alarm.* Its own unsigned probes land in the
  metrics as `refused` — about 15 per 5 minutes on each of `webhook:variables` and
  `mcp:unauthorized` — so 3 real errors in 18 counted requests came out under 20%
  and a genuine error storm could pass. The rate is now errors / (count − refused),
  and a zero-or-negative denominator with errors ≥ 3 is itself a breach.
- *A lost alarm could never restart.* `start()` trusted a stored `armed` flag; if
  the platform lost the alarm, repeated `/start` calls claimed it was already
  running while nothing ever ticked again. The actor now treats itself as running
  only when `getAlarm()` returns a time no more than 60 s in the past; otherwise it
  re-arms and logs `rearmed_lost_alarm`.

**The assistants' model list differs from Inference's (422 on save).** Spec 27
named `zai-org/GLM-5.3` for the care desk; saving that assistant to the live API
answered `422` — the model is on Telnyx Inference, where GLM-5.3 and
GLM-5.3-Flash between them wrote this repo, but not in the assistants' model
list. `GLM-5.3-Flash` is on the assistants' list (it runs the main flow); the
care assistant runs `zai-org/GLM-5.2`
([`assistant/config.ts`](../assistant/config.ts)).

**The hand-over that asked its own question (14/15, then 30/30).** The live run
after spec 27 failed scenario 10 — 14 of 15 passed. The caller asked for a ticket
mid-booking and the main assistant replied "I'll pass you to the care desk ...
Would you still like to choose one of the delivery windows?" — it announced the
hand-over and then asked its own question. On chat an LLM edge is judged after
the reply, so the trailing question kept the conversation on the main assistant,
and the caller had to ask twice. Spec 29 made the promise rule exact — one short
sentence, no question, no offer — and made `isHuman` judge the caller's own
message by itself; the chat tests now assert care is on record right after the
asking turn and that the reply on that turn carries no question mark. The next
two live rounds passed 30 of 30.

## The switch that did not stop the offer, and the early goodbye

Both were found on 27 December 2026 by running live conversations, not by unit tests.

- **Switch.** With `reschedule_enabled` false in KV, the assistant still read out delivery windows, 2 of 2 times. The
  transcripts showed `list_delivery_slots` returning `ok`: only hold and confirm checked the flag. After the fix, 3 of 3
  callers were told it was unavailable and got a ticket (specs/21).
- **Goodbye.** In 2 of 12 runs the assistant asked "Is there anything else I can help with?" and said goodbye before
  the caller could answer. On chat, Telnyx judges LLM edges in a separate call after each reply, and our condition
  "has nothing further" was true as soon as the task was done. The condition now needs the caller's own words, and
  every scenario fails if a goodbye follows an unanswered question. 26 of 26 runs passed afterwards (specs/22).

## The first voice calls, and the retest from recorded speech

The first three browser voice calls (27 December 2026, channel `phone_call`) each connected, used the right tools
and hung up — and surfaced three problems the chat tests could not show:

- **Booked without a separate yes.** One caller sentence — "pick one of the times it offers, then say, yes, confirm
  that" — led to `list_delivery_slots`, `hold_slot` and `confirm_reschedule` in a row; the windows were never read
  out. `flow_transitions` showed the call went `n_notice -> n_intent -> n_goodbye`: MCP tools are available in every
  node (see "Tool scoping, measured" in the assistant README), so the model did everything from `n_intent` and the
  `n_reschedule` instructions, which hold the "explicit yes" rule, were never active. Fix: the booking rules went
  into `BASE_INSTRUCTIONS` (they apply in every step) and the stored `verified` value got expression edges out of
  `n_intent`, so a verified call reaches `n_service` deterministically instead of talking from `n_intent`.
- **Web visitor treated as a known phone number.** `telnyx_end_user_target` was `gencred7pfC7p...@sip.telnyx.com.au`,
  and `digitsOnly` picked the digits out of that random name and used them as the caller's phone number — the next
  call was greeted "Siti" before verification, and two different visitors could share a profile. Fix: `callerPhone`
  refuses anything that is not a phone number, so a web visitor yields no profile at all.
- **Slow answers.** `list_delivery_slots` took 3.3 s, 2.4 s of it the KV flags read; the flags read started only
  after the other lookups finished. Fix: every tools/call starts the flags read at the beginning, without waiting,
  and the gates await that same read; a tool that needs no flags never waits for it.

After the fixes, two more browser voice calls, played from recorded speech, passed. The words that had caused the
early booking now get the windows read out, one held, and a booking only after a further yes; `flow_transitions`
shows `n_intent -> n_service` by the new expression edge in both calls, and `n_service -> n_reschedule` in the
second. A web visitor is no longer linked to a profile. After the change, `list_delivery_slots` took 24 to 181 ms
in the chat runs — against 3.3 s on the first voice call; caches differ, so that is not a like-for-like comparison.
The assistant began answering 1.0 to 4.1 s after the caller stopped. Five voice calls in total (specs/23).

## The upload that held up the caller

**Specs 26, 30 and 31.** A ticket is only an id until its case file lands in object storage, and the first
version wrote that file inside the caller's own actor.

### Symptom

Four live tickets on 27 December 2026, each timed by a script calling the MCP
endpoint from Singapore: the tool call after `create_escalation_ticket` took
3,379, 1,751, 1,743 and 1,741 ms. These are client round trips; the same
client's tool calls that had nothing queued took about 0.4 to 0.5 s, so the call
after the ticket was six to eight times slower. Every unit test passed the whole
time; the delay existed only in the live actor's serialised dispatch, which no
fake reproduces. (The 77 ms quoted below is a server-side figure for
`create_escalation_ticket` itself — a different measure than these round trips,
not to be compared with them.)

### What the trace showed

The spans those conversations had recorded named the culprit: the `storage` hop of the case-file put itself
took 3,445, 1,933, 1,924 and 1,919 ms. The caller was not waiting on the assistant or on the tool — the tool
was queued behind one object-storage upload.

### Cause

An actor runs one method at a time — an alarm included. The alarm that wrote the case file belonged to the
conversation's own `CallSession` actor, so while the bucket put ran, everything the caller did next on that
conversation queued behind it, and the next tool call's own span write waited its full 250 ms cap before
being dropped. Nothing was wrong with storage; the work was in the wrong actor.

### The fix not taken

A shorter timeout on the put. Not taken because it would only hide the symptom: cutting the upload short does
not make the file arrive — it either retries late anyway or loses the file, while the caller still waits in
smaller slices. The cause is where the work runs, not how long one put takes.

### Fix

Spec 31 split the write path in two actors. `CallSession` (one per conversation) keeps the outbox: the
ticket and the pending case file go into one storage write, then an alarm is set for now, and that alarm only
hands the entry to `CaseWriter.enqueue` and clears it when that is acknowledged. `CaseWriter` (one instance
per ticket id) arms its own alarm at enqueue time; the alarm does the put with backoff — 5 s, 30 s, 2 min,
then every 10 min, at most 24 h from creation, then logged as given up — so the caller never waits for object
storage and a storage outage never fails a ticket: the worst it can do is make the file late. The writer
reports one span per attempt back through `CallSession.recordSpan`, started but never awaited: awaiting it
would let the writer's alarm queue behind the conversation's actor again.

The review of the split found two more bugs before release, each fixed with a failing test first:

- *A lost acknowledgement.* `enqueue` resolved even when its own `setAlarm` failed; the session cleared its
  outbox, and the entry sat in the writer with nothing to deliver it — nothing ever retried. The writer now
  acknowledges only once it holds the entry AND its alarm is armed; a failed arm reaches the session, which
  keeps the entry and retries with the same backoff.
- *A two-actor deadlock.* On a redelivered hand-off the writer awaited its span write into the session —
  which was itself waiting for the writer's `enqueue` — a cycle that only the platform's method timeout
  would break; the Stateful Actors API reference, under "Dispatch Rules", gives methods a wall-clock
  budget of 30 s by default, failing with `ActorMethodTimeoutError`. The span write is started, its
  rejection handled, and the alarm moves on; losing a span is allowed and never causes a second write.

### After

Four more tickets, same measurement: the next tool call took 579, 385, 413 and 467 ms — while the puts were
still slow, 3,151, 1,959, 1,950 and 1,939 ms. Storage did not get faster; the caller stopped waiting on it.

## The hand-over that was only announced

**Specs 33 to 35.** A browser voice call (call D, 27 December 2026) made the
whole failure visible: the caller asked for a ticket mid-booking, the main
assistant said "I'm passing you to the care desk now" — and stayed. The
caller never reached the care desk. The chat tests passed their own
assertions, but the chat rounds before that call were not clean: 3 of 60
failed, one of them a hand-over a turn late — a failure we blamed at the time
on the platform's judging.

### Why chat could not see it

On calls an LLM edge is offered to the model as a tool (`transition__<edge
id>`) that must be selected in the same turn as the reply; on chat, Telnyx
judges edges in a separate call after the reply. The chat scenarios assert on
the conversation's recorded assistants and tool calls, and those all move
correctly when a rule is only announced: the reply itself looked right, so
nothing failed offline. The chat tests could not test a mechanism chat does
not have.

### Two wordings that did not hold

The first spec-33 wording ("…in that same reply select the routing option
that hands the caller to the care desk") held on chat — 15/16, then 16/16 —
but its one chat failure invented a slot id "care_desk" for
`confirm_reschedule`; there was no live call on this wording. Wording B
("…call the transition tool for the care desk when you have one") was picked
by the spec-33 replays and went live — and chat got worse: 15/16 and then
13/16. The shared rule had come to name a tool that exists only on calls,
and the chat model improvised: a tool named "None", or an empty slot id, and
once the hand-over was late, no ticket at all. Spec 34 then moved the
call-only half out of the shared rule and into the care edges' prompt — on
chat the separate judging call reads those prompts, the assistant does not —
and live chat measured 15/16, 13/16, 15/16: the booking-tool misuse was
gone, but the hand-over reply still carried a question of main's own, the
hand-over still landed a turn late, and the care desk still asked for a
tracking number.

### Why the direct replays misled

The spec-33 replays did offer the edges to the model as tools; what they
lacked was tool calls in the history and the full tool definitions, so
call-shaped behaviour stayed hidden and the replays understated the problem.
Spec 34's replays added those (real tool definitions, histories that include
tool calls), but replays are not calls: the three leftovers never appeared
in them either. They only showed up when the variants ran on throwaway copies
of both assistants through Telnyx's own chat API (deleted afterwards).

### The two causes

- The late hand-over was ours, not the platform's. On chat every LLM edge
  gets a verdict and the first true one in declaration order wins, and
  "raise a ticket, I need a delivery next week" also satisfies "wants to
  move the parcel" — which was declared before the hand-over edge. The
  measured cause of the turn-late hand-over is this order, not the wording
  of the reply.
- The voice-call failure of call D came from the spec-29 rule's "the
  hand-over happens by itself": nothing told the model to select the edge.
  "Nothing else" alone is not the cause — the final rule keeps it, with the
  select instruction in the edge prompt.

### What was measured

Variants on real assistant copies over the chat API:

| Variant | Result |
|---|---|
| Spec 34 rule | main's hand-over reply asked a question in 4 of 20 |
| Rule ending "and nothing else: no question, no offer, no other option." | 0 of 40 (20 of them with one more sentence after it) |
| Care desk step as in spec 34 | ticket on the turn the problem was given, 9 of 10 |
| Care desk step: ticket the very next action, no tracking question | 20 of 20 |
| Ticket asked mid-booking, care edge listed last (as it was) | handed over on that turn, 12 of 20 |
| Same, care edge listed first | 20 of 20 |

Call replays (the model called directly with the edges as tools, 30 each for
first ask, asking again, and person first): "nothing else" plus the spec-34
sentence in the edge prompt 90/90; "nothing else" without that sentence
72/90. The fix: the care edge declared first in every step (a `validate.ts`
rule and a test hold it), the measured rule ending, and the care desk's
very-next-action ticket with no tracking-number ask. Live chat rounds after
the fix: 15/16, 16/16, 16/16 — scenarios 6, 10, 13 and 14 passed in all
three; the one failure was scenario 7, where the assistant read
`out_for_delivery` from `get_parcel_status` and refused correctly from the
company facts without calling a booking tool, but the scenario only accepted
a tool result with reason `not_reschedulable`.

The voice retest, 27 December 2026, replayed the same two recorded calls as
before the fix, over the browser (`phone_call` channel), with specs 33 to 35
live:

| Call | Before | After |
|---|---|---|
| Person first, then a crushed parcel | reached the care desk, no ticket, "help you personally" | care desk, said it is not a person, ticket on the turn the damage was described, refused to book a window |
| Ticket instead of a window, mid-booking | announced and stayed, no ticket | care desk, ticket on that turn |

Both calls ended by themselves. Two calls is a check, not a rate. Seen in
the same calls: 7.5 and 8.2 s from the end of the caller's request until the
care desk spoke, and 8.4 s when it made the ticket on the next turn;
`create_escalation_ticket` itself took 0.6 and 1.5 s in the backend logs.

## The outage the watchdog saw first

The voice retest had to wait out a real Telnyx API outage. The watchdog's
deep check was down from 11:07:59 to 11:24:32 UTC (http_503) after a 41 s
one at 11:05:55, while Telnyx's status page said "All Systems Operational"
when read at about 11:09. The balance and assistants APIs also returned 503.
The other three checks stayed up: the edge function itself answered. Nobody
was alerted by the watchdog: no alert destination is configured, so the
outage shows in the watchdog's status history, not in a notification.

## The second parcel that borrowed a postcode

**Spec 37.** A browser voice call through `/call` (27 December 2026,
conversation `a6b9a7eb-6f87-4bdf-b4a2-fca5c8b67ac2`): the caller verified
`MP1001` with postcode 520123 and asked to move the delivery —
`flow_transitions` recorded `n_intent -> n_verify -> n_service ->
n_reschedule`. In `n_reschedule` the caller said "I wanna move a different
parcel", then "m p one zero zero three".

The assistant never asked for the new parcel's postcode. It called
`verify_caller {"postcode":"520123","tracking_number":"MP1003"}`: the first
parcel's postcode. The tool answered `verified: "no"`. The caller repeated
the tracking number and the same call was made again — two of MP1003's five
allowed failures were used up by the assistant, not by the caller. No
further transition is on record: the call stayed in `n_reschedule`. The
server behaved correctly: it refused, and nothing changed in `backend/`.

Two causes, both ours:

- `n_reschedule` had no edge to `n_verify_other`. `n_service` and `n_faq`
  had one; the reschedule step was left out. So the step whose instructions
  say "collect the new tracking number and its postcode" could not be
  reached from there.
- The rule "a parcel is verified with its own postcode" lived only in the
  `verify` and `verify_other` step instructions. MCP tools are callable in
  every step (measured, see "Tool scoping, measured" in the assistant
  README, and spec 23 for the same shape of bug), so a rule that must hold
  whenever `verify_caller` is called has to be in the base instructions.

The fix, in `assistant/`: the missing LLM edge `e_reschedule_verify_other`
(declared after the care edge, before `e_reschedule_service`, so a
different parcel wins over going back to this parcel's status), the
per-parcel postcode rule in the base instructions, and one sentence in the
reschedule step: a different parcel needs its own tracking number and
postcode. Scenario 15 replays the pivot on chat.

The retest ran on 27 December 2026 with specs 36 and 37 live. Two live chat
rounds came to 17 of 17, then 16 of 17: scenario 15 passed in both, and the
one failure was scenario 14 — an early goodbye over an unanswered question,
the known LLM-edge judging limit, not this change. One browser voice call
then replayed the failing call from recorded speech (conversation
`4233776f-7f85-4123-87c5-d30f1bc8566c`): `flow_transitions` showed
`n_reschedule -> n_verify_other` by `e_reschedule_verify_other`; the
assistant asked "Could you give me the six-digit delivery postcode for
MP1003?"; `verify_caller` was called once for MP1003, with 820145, and
returned `verified: "yes"`; and the call ended by itself through
`n_goodbye -> n_hangup`. One call is a check, not a rate.

Reading the graph for the same kind of gap then found one more missing
route: the two verification steps had no edge to `n_goodbye`, so a caller
who declined after a failed verification could not end the call (spec 38).
`validate.ts` now refuses a prompt node without its exits.
The live chat round with spec 38 released passed 17 of 18: scenario 16
(wrong postcode, then goodbye) and scenario 15 both passed. The failure was
scenario 14 again, this time with the hand-over a turn late: the caller
asked for a person on the first turn, the assistant said it was passing
them to the care desk, and the conversation was still on the main assistant
after that turn. Scenario 14 has now failed in two of the three rounds
since spec 36, in two different ways, on a step neither spec 37 nor spec 38
changed. Both are the chat channel's separate edge judging (see
[platform-notes.md](platform-notes.md)); three rounds are too few to say
whether its rate has changed, and it has not been seen on a voice call.
