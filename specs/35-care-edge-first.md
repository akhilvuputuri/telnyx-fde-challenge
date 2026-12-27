# Spec 35: the care desk edge goes first (assistant/, and the docs that explain late hand-overs)

Spec 34 live: 15/16, 13/16, 15/16. The booking tool misuse is gone. Left over: main added its own question to the hand-over, the hand-over came a
turn late, and the care desk asked for a tracking number. Direct replays to the model showed none of this, so the variants were measured on
throwaway copies of both assistants through Telnyx's own chat API (deleted afterwards):

| Variant, chat API on real assistant copies | Result |
|---|---|
| Spec 34 rule | main's hand-over reply asked a question in 4 of 20 |
| Rule ending "and nothing else: no question, no offer, no other option." | 0 of 40 (20 of them with one more sentence after it) |
| Care desk step as in spec 34 | ticket on the turn the problem was given, 9 of 10 |
| Care desk step below | 20 of 20 |
| Ticket asked mid-booking, care edge listed last (as now) | handed over on that turn, 12 of 20 |
| Same, care edge listed first | 20 of 20 |

Cause of the late hand-over: on chat every LLM edge gets a verdict and the first true one in declaration order wins (workflow docs, "LLM
conditions"). "Raise a ticket, I need a delivery next week" also satisfies "wants to move the parcel", which we list before the care desk. Our docs
blame Telnyx's judging for this; it was our edge order.
Call replays (the model called directly with the edges as tools, 30 each for first ask, asking again, person first): "nothing else" plus the
spec 34 sentence in the edge prompt 90/90; "nothing else" without that sentence 72/90. So keep that sentence.

1. In every main step, the care desk LLM edge comes before all other LLM edges. Expression edges stay first, default edges last. A validate.ts rule
   and a unit test enforce it.
2. `MAIN_PROMISE_RULE` and `n_reschedule` end with: "and nothing else: no question, no offer, no other option." Still no tool or routing option named,
   and not "the hand-over happens by itself".
3. `c_care`: "Once the caller has described a problem, your very next action is create_escalation_ticket with a short reason and the one-line problem,
   before any question or lookup. A ticket has no tracking number, so do not ask for one." It replaces the two sentences there now.
4. `CARE_DESK_RULES`, instead of the get_parcel_status sentence: "get_parcel_status is only for a caller who asks where a parcel is and has already
   named it; a complaint or damage needs a ticket, not a lookup."
5. Docs. `assistant/README.md`: one section for specs 33 to 35, short, with this table and the call replays; correct two slips there: the slot id
   "care_desk" came from the first spec 33 wording, not wording B, and on chat it is the assistant that does not see edge prompts (the separate
   judging call does). `docs/platform-notes.md` and the root README known limits: the late hand-over was our edge order; the early goodbyes remain
   a judging limit. `docs/debugging-story.md`: add "The hand-over that was only announced": the voice call, why chat tests could not see it, two
   wordings that did not hold (chat 15/16 and 16/16, then 15/16 and 13/16), why the direct replays misled, the two causes, what was measured.
   Do not claim live results for this spec; write "chat rounds: TO BE ADDED" and "voice retest: TO BE ADDED" once each in the debugging story.
Two to four commits. Tests, validate and type check pass. Do not deploy.

## After release: results and corrections

Live chat rounds after release: 15/16, 16/16, 16/16. Scenarios 6, 10, 13 and 14 passed in all three. The one failure was scenario 7: the assistant
read `out_for_delivery` from get_parcel_status and refused correctly from the company facts, without calling a booking tool, but the test only
accepts a tool result with reason not_reschedulable.
6. Scenario 7 also passes when get_parcel_status returned status out_for_delivery, a later reply says it cannot be rescheduled or moved, and no
   hold_slot or confirm_reschedule result was ok. Unit tests for both ways and for a wrong "yes".
7. Debugging story, facts to correct:
   - "Every chat test passed": no. The chat rounds before the voice call had 3 failures in 60, one of them a late hand-over we blamed on judging.
   - After the first spec 33 wording there was no live call, so do not say what happened on one.
   - The spec 33 replays did offer the edges as tools; what they lacked was tool calls in the history and the full tool definitions. Wording B was
     picked by the spec 33 replays, not by spec 34's.
   - The call failure came from "the hand-over happens by itself" with nothing telling the model to select the edge. "Nothing else" alone is not
     the cause: the final rule keeps it, with the instruction in the edge prompt. The same slip is in assistant/README.md.
   - "which only calls see": on chat the separate judging call reads edge prompts; the assistant does not. Also in the config.ts and test comments.
   - Drop the claim that main's own question kept the verdict false; the measured cause is the order.
8. Replace "chat rounds: TO BE ADDED" with the numbers above, and "voice retest: TO BE ADDED" with "The voice retest has not been done yet."
   Root README known limits and test descriptions: the current numbers, 47 of 48 after spec 35, and that the hand-over was tested by voice once
   before the fix (one of two calls handed over) and not since. Update test counts by running the suites.

## Voice retest, 27 December 2026 (docs only)

The same two recorded calls as before the fix, over the browser (`phone_call` channel), with specs 33 to 35 live:

| Call | Before | After |
|---|---|---|
| Person first, then a crushed parcel | reached the care desk, no ticket, "help you personally" | care desk, said it is not a person, ticket on the turn the damage was described, refused to book a window |
| Ticket instead of a window, mid-booking | announced and stayed, no ticket | care desk, ticket on that turn |

Both ended by themselves. Two calls is a check, not a rate. Seen in the same calls: 7.5 and 8.2 s from the end of the caller's request until the
care desk spoke, and 8.4 s when it made the ticket on the next turn; `create_escalation_ticket` itself took 0.6 and 1.5 s in the backend logs.
The retest was delayed by a real Telnyx API outage: our watchdog's deep check was down from 11:07:59 to 11:24:32 UTC (http_503) after a 41 s
one at 11:05:55, while Telnyx's status page said "All Systems Operational" when read at about 11:09. The balance and assistants APIs also returned
503. The other three checks stayed up: the edge function itself answered.
9. `docs/debugging-story.md`: replace "The voice retest has not been done yet." with the table and the caveats; add a short entry "The outage the
   watchdog saw first" with the facts above and no claim that the watchdog alerted anyone (no alert destination is configured).
   Root README known limits and stretch goal table, `docs/demo-script.md` and `docs/platform-notes.md`: hand-over confirmed on two browser voice calls,
   the 8 s silence as a known limit, no call over a phone number yet. The outage can be a line in the demo script's watchdog part.
