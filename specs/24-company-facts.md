# Spec 24: company facts must be known in every step (assistant/ only)

Live chat, 27 December 2026: "What are your opening hours?" was answered "I don't have our opening hours to hand", and
scenario 11 still passed. On chat the first reply comes from n_intent, before the edge to n_faq is judged, and only the
n_faq prompt holds the facts.
1. Export one constant `COMPANY_FACTS` (hours, delivery windows, no Sunday delivery, reschedule rule) and use it in
   BASE_INSTRUCTIONS and in the n_faq prompt, so there is one source. Avoid a circular import (put it in its own file if needed).
2. `chat-test.ts`: scenarios 5 and 11 also require the reply to the hours question to give the hours: a pure exported helper
   that accepts 8am/8 am/eight and 8pm/8 pm/eight for opening and closing, unit-tested with the bad reply above.
3. assistant/README.md: one line on the cause, and in the limits: on chat the goodbye edge can still fire over an
   unanswered question, 1 of 28 runs after spec 22; on calls the model itself chooses the transition and it has not
   been seen in 5 voice calls.
Done when assistant tests, validate and typecheck pass. Do not deploy. Never use git stash, checkout or reset.
4. Voice results in README.md, docs/debugging-story.md and docs/demo-script.md (this item may touch them): after spec 23 two more
   browser voice calls, played from recorded speech, passed. The words that had caused the early booking now get the windows read
   out, one held, and a booking only after a further yes. `flow_transitions` shows n_intent -> n_service by the new
   expression edge in both, and n_service -> n_reschedule in the second. A web visitor is no longer linked to a profile.
   list_delivery_slots took 24 to 181 ms in the chat runs after the change (3.3 s on the first voice call; caches differ, so
   not a like-for-like comparison). The assistant began answering 1.0 to 4.1 s after the caller stopped. Five calls in total.
