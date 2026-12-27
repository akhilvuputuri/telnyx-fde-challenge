# Spec 32: documents for the stretch goals (docs, READMEs only)

Everything below was measured on 27 December 2026. Use these numbers, invent none, and read the code where unsure.
1. Root `README.md`: a table of all eight stretch goals of the brief (multi-assistant routing, variable-comparison edges, actor alarms,
   KV feature flags, custom dynamic variables, object storage, distributed tracing, shared actors): where in the code, live URL if any,
   how it was tested. Update component list, test counts (run them: backend, assistant, watchdog, trace), setup steps for `trace/` and the bucket.
   "Known limits": over chat, Telnyx judges LLM edges after each reply, and it chose wrong in 3 of 60 runs after the last assistant change
   (2 early goodbyes, 1 hand-over a turn late; rounds were 15/15, 15/15, 14/15, 13/15). Early goodbye was not seen in 5 browser voice calls,
   which were all before the care desk existed. The hand-over has not been tested by voice. No call over a phone number yet.
2. `docs/debugging-story.md`: add "The upload that held up the caller", evidence first: symptom (next tool call 3,379/1,751/1,743/1,741 ms),
   what the trace showed (put 3,445/1,933/1,924/1,919 ms), cause (one actor, one method at a time, alarm included), the fix not taken
   (a shorter timeout) and why, the fix, after: next call 579/385/413/467 ms with puts still 3,151/1,959/1,950/1,939 ms. The review also found a
   lost acknowledgement and a two-actor deadlock before release. These times are client round trips from Singapore. All unit tests passed while the
   delay existed. Add short entries: GLM-5.3 refused for assistants (422 on save), the hand-over that asked its own question (14/15, then 30/30).
3. `docs/architecture.md`: CaseWriter, bucket, trace function in the diagrams; Actor vs KV vs object storage vs function reasoning.
4. `docs/demo-script.md`: 8 to 10 minutes in total. Open the trace page of the live call; the care desk hand-over; the ticket's case file.
   Keep the phone number `TO BE ADDED`.
5. What works well and what does not on the platform: add per-assistant `allowed_tools` works while per-node limiting did not, storage bindings work inside
   alarms (undocumented), model list differs for assistants, chat edge judging.
Plain sentences. Two to five commits.
