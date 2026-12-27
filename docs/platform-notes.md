# What works well on the platform, and what does not

Everything here was measured on 26-27 December 2026 against Telnyx Edge Compute
and the Telnyx assistant platform; the commands and output live in
[`backend/FINDINGS.md`](../backend/FINDINGS.md) and the [`spikes/`](../spikes/).
This page is the short list, in plain sentences.

## Works well

- **Per-assistant `allowed_tools` works.** MCP tools attach per assistant and
  cannot be limited per node (next section), but each assistant has its own
  tool allow-list, and the two lists together cover all six tools —
  [`assistant/validate.ts`](../assistant/validate.ts) enforces that offline
  before every deploy. Live: the main assistant cannot create a ticket because
  the tool is not on its list, the care desk owns `create_escalation_ticket`,
  and what held in every round is the tool scoping — scenario 13 asks the care desk to book a slot, and in all four rounds after the spec-29 wording change no booking tool ran. The LLM
  edge judging is what misfired: scenario 10 failed twice (one late
  hand-over, one early goodbye) and scenario 7 once — 3 of the 60 runs. The
  hand-over itself was confirmed on two browser voice calls on 27 December
  2026, the same two recorded calls replayed with specs 33 to 35 live: the
  care desk took over on both and made the ticket on the turn the problem
  was described, and both calls ended by themselves —
  two calls is a check, not a rate.
- **Storage bindings reach inside a Stateful Actor's `alarm()`.** The docs show
  `[storage.cloudstorage.*]` bindings used from function code (`env.<BINDING>`
  in the fetch handler); no doc shows a binding inside an actor. It works: the
  `CaseWriter`'s alarm has been putting real case files into the bucket through
  `this.env` since 27 December 2026 — four live puts, timed in
  [debugging-story.md](debugging-story.md#the-upload-that-held-up-the-caller).
  Undocumented behaviour, so it is handled defensively: if the binding were ever
  not injected, the alarm would log `case_file_retry`/`case_file_gave_up` and
  the ticket itself would still stand.
- **Variable-comparison (expression) edges are deterministic.** `verified ==
  "yes"`, `verified == "locked"`, `reschedule_enabled == "no"` and
  `telnyx_conversation_duration_secs >= 600` route without a model call on
  voice — the live calls showed `flow_transitions` stepping
  `n_intent -> n_service` by the expression edge (specs/23).

## Does not work, or differs from what you would expect

- **Tools cannot be limited per workflow node.** Measured on a test assistant:
  `tools_mode: "replace"` with `tools: []` on every prompt node still ran the
  MCP tool, 3 of 3. The backend refuses out-of-turn calls itself, and the
  ticket tool moved onto the second assistant (above).
- **The assistants' model list differs from Inference's.** `zai-org/GLM-5.3` is
  served by Telnyx Inference but is not available to AI Assistants: saving the
  assistant with it answered `422`. The care desk runs `zai-org/GLM-5.2`;
  `GLM-5.3-Flash` is on the assistants' list and runs the main flow.
- **On chat, LLM edges are judged in a separate call after each reply.** That is
  the mechanism behind the early goodbyes: the goodbye edge fired as soon as the
  task was done ("has nothing further", spec 22), and the early goodbyes remain a
  judging limit. The late hand-over looked like the same limit but was our own
  edge order: every LLM edge is judged and the first true one in declaration order
  wins, and "raise a ticket, I need a delivery next week" also satisfied "wants to
  move the parcel", which was declared before the hand-over edge. Spec 35 declares
  the care edge first in every step, with a `validate.ts` rule and a test. (The
  opening-hours failure of spec 24 had a different cause: the company facts
  lived only in the FAQ step's prompt, so the intent step could not answer
  them.) After the spec-29 wording change the judging chose wrong in 3 of 60
  live runs — 2 early goodbyes and 1 hand-over a turn late (rounds 15/15,
  15/15, 14/15, 13/15). On calls the same edges are offered to the model as
  transition tools inside the reply turn.
- **KV reads measure 644 ms to about 1.2 s here** and KV has no transactions —
  that is why the flags are cached 60 s and served stale up to 10 min, and why
  a 700 ms budget once lost the race (see
  [debugging-story.md](debugging-story.md)). Related: the runtime offers no
  `waitUntil`, so post-response work (the metrics flush, the background flag
  refresh) is fire-and-forget and can be lost to a container freeze; the next
  one lands, which makes `/metrics.json` near-real-time rather than exact.
- **No phone number could be bought** for this account: Trial and Paid accounts
  are limited to local numbers of the account's own country, and a Singapore
  number needs company registration papers; a Trial account also accepts calls
  only from its own verified number. So the dialled path is untested — the browser
  voice calls (five earlier ones, two that exposed the hand-over bug and the two-call retest) on Telnyx's
  `phone_call` channel are the closest evidence.
- **The hand-over is silent for about 8 s.** On the retest's two voice calls,
  7.5 and 8.2 s passed from the end of the caller's request until the care desk
  spoke, and 8.4 s when it made the ticket on the next turn;
  `create_escalation_ticket` itself took 0.6 and 1.5 s in the backend logs, so
  the wait is not the backend tool.
