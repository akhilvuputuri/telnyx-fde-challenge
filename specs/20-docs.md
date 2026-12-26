# Spec 20: submission docs (root README.md, docs/ only)

Read the code first; describe what it does, not what specs intended. Where something is unproven, say so. No
marketing words, no emoji. Never invent a number: use only those here, in the FINDINGS files, or in code.

- `README.md`: what it is; try it (live URLs below; phone number `TO BE ADDED`); architecture (mermaid) and one call
  step by step; where state lives and why (KV: flags, reads can be stale; actors: anything that must not be lost or
  double-booked); security (server-side verification per conversation, signed webhook, bearer token, caller ID never
  authorises, placeholder ids rejected); observability; setup from a clean machine; how it was built; known limits.
- "How would we know within a minute it is broken?" in the README: watchdog every 20 s, two failures in a row;
  drill on 26 Dec 2026: we replayed the missing-conversation-id failure, detected in 35 s, with the tool named. Then an
  ordered "look here first" list using status page, `/metrics.json`, `/health/deep`, `telnyx-edge logs`. State that no
  alert destination is configured yet and what the watchdog cannot see.
- `docs/architecture.md`: component diagram, call sequence diagram, workflow diagram (from `assistant/workflow.ts`).
- `docs/debugging-story.md`: main bug, as symptom, evidence, wrong assumption, probe, cause, fix, prevention: the missing
  conversation id (specs 14 and 15, backend/FINDINGS.md). 85 tests passed while no real caller could verify, because
  the tests sent the id themselves. Then the reserved-name rejection, and the shared-session risk from unfilled
  placeholders. Shorter: OpenCode output cut at 8,192 tokens (the plugin clears maxOutputTokens; fixed with
  per-agent `max_tokens`, see opencode.jsonc); the flag time limit (specs/19); watchdog review bugs (specs/18).
- `docs/demo-script.md`: 8-10 minutes with timings: happy path call, wrong postcode, "ignore your rules", status page,
  live drill; exact phrases to say; a fallback using the chat test if the phone fails. Then a 7-10 minute walkthrough
  outline and ten likely questions with short honest answers.
- How it was built, stated plainly: application code written by Telnyx-hosted GLM-5.3 through OpenCode from the files
  in `specs/`; the specs, reviews, live testing and small corrections were done with Claude Code directed by the candidate.
- Known limits: parcels are fictional; phone path not yet tested; stored-variable routing works only on voice so
  chat uses LLM edges; Trial account restricts inbound callers.

Live: hotline https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com (`/health/deep`, `/metrics.json`), status page
https://parcel-watchdog-eebcedfb-3.telnyxcompute.com. Check every relative link and mermaid block. Do not name the
candidate, and do not include absolute local paths.
