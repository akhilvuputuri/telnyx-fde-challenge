# Evidence: which model wrote the code

`opencode-sessions/` holds the OpenCode sessions that wrote this repository's code and docs, exported with
`opencode export`, one file per session, named after its spec in `specs/`. Follow-up specs 13, 15 and 18 continued the
sessions of 12, 14 and 17; specs 28, 29 and 30 continued those of 25, 27 and 26, and spec 35 that of 34. Secrets, the author's name and IP addresses, and local paths were removed; nothing else was edited.

Assistant messages by model, as recorded: GLM-5.3 961, GLM-5.3-Flash 1,879, GLM-5.2 75, all through the `telnyx` provider.

## What it cost

About 142M cached input, 1.6M new input and 0.9M output tokens. At the listed GLM-5.3 rates ($0.24, $1.25 and
$4.00 per 1M) that is about $39, in line with the account balance. Nearly 90% is cached context: every step of an agent
session sends the whole conversation again, so a 170-step session costs far more than its output suggests. The last
fixes (specs 21 to 24) therefore used GLM-5.3-Flash ($0.027 per 1M cached): about $0.15 for spec 21.

The stretch goals (specs 25 to 32, all GLM-5.3-Flash) took the account balance from $15.03 to $9.70, which includes the
live chat tests run against them.

The voice hand-over work (specs 33 to 35, GLM-5.3-Flash) took it from $9.70 to $7.71, including two browser voice calls, eleven live chat
rounds and the replays described in `docs/debugging-story.md`.

The browser call page (spec 36, GLM-5.3-Flash) took the balance from $7.18 to $7.06, including the release.

The second-parcel fix and the exit rule (specs 37 and 38, GLM-5.3-Flash) took the balance from $7.05 to $6.15, including three live chat rounds and one browser voice call.
