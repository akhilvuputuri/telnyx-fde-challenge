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
