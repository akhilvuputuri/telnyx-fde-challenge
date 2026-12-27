# Spec 36: a browser call page, and browser calls switched on in code

## Why

There is still no phone number (see the README's known limits), so a reviewer cannot talk
to the assistant. Telnyx's browser widget reaches the same assistant over the same
`phone_call` channel the nine test calls used. Browser calls were switched on by hand for
those tests and off again afterwards; the owner has now decided to leave them on until the
demo. Two consequences:

1. The switch must live in `assistant/config.ts`, or the next `deploy.ts` run may put it
   back and nobody would know why calls stopped.
2. Reviewers need a page with the widget on it. The hotline function already has a public
   HTTPS URL, which the microphone needs.

## What to build

### A. `GET /call` on `parcel-hotline`

- New file `backend/src/callPage.ts` exporting `HOTLINE_ASSISTANT_ID`
  (`"assistant-ed1b372a-1026-4b09-9ff2-f08d057df279"`), `WIDGET_VERSION` (`"0.37.0"`) and
  `callPageHtml(): string`. The page is static: nothing from the request is put into it.
- Route in `backend/src/index.ts`, next to `/health`: `GET /call` answers 200 with
  `content-type: text/html; charset=utf-8` and `cache-control: no-store`; any other method
  answers 405 in the same JSON shape as the other routes. It logs the usual `request` line.
  It touches no actor, KV or bucket, and records no metrics (like `/health`).
- The page, in plain HTML with a small inline `<style>` (readable on a phone, no external
  CSS or fonts):
  - Title and heading "Merlion Parcel hotline: talk to it".
  - One short paragraph: a demonstration with made-up parcels; the call is recorded by
    Telnyx; it uses your microphone; headphones help.
  - How to start: press the call button at the bottom right, allow the microphone, wait for
    the opening notice to finish.
  - Three things to try, as short lists of what to say:
    1. Move a delivery: parcel MP1003, postcode 820145, pick a time, say yes, say goodbye.
    2. A wrong postcode (MP1006 with 111111), then ask to speak to a person.
    3. Ask what the opening hours are.
  - The six test parcels as a table (tracking number, postcode, state), taken from
    `backend/src/seed.ts` so the page cannot drift from the seed: build the rows from the
    seed data, not by retyping them.
  - A note that the first answer after a hand-over to the care desk can take about 8 s.
  - Links to the status page (`https://parcel-watchdog-eebcedfb-3.telnyxcompute.com`) and
    the repository's README.
  - The widget: `<telnyx-ai-agent agent-id="…"></telnyx-ai-agent>` and
    `<script async src="https://unpkg.com/@telnyx/ai-agent-widget@<WIDGET_VERSION>"></script>`.
    The version is pinned; do not use `@latest`.
- Any value placed into the HTML from the seed goes through an HTML-escape helper.

### B. Browser calls in the assistant config

- In `assistant/config.ts`, the **main** assistant's `telephony_settings` gains
  `supports_unauthenticated_web_calls: true`, with a comment saying why it is on (no phone
  number; the `/call` page needs it), what it costs (anyone with the page can start a call
  that spends credit; each call ends at `CALL_TIME_LIMIT_SECS`), and that removing the line
  switches it off at the next deploy. The care assistant is not changed: callers reach it
  only by hand-over.
- `assistant/validate.ts` needs no new rule.

### C. Tests

- `backend/tests/spec36-call-page.test.ts`:
  - `callPageHtml()` contains the assistant id exactly once inside the widget element, the
    pinned widget URL, and every seed tracking number with its postcode.
  - It contains no `{{`, and none of the values of `MCP_TOKEN` or `TELNYX_PUBLIC_KEY` when
    those are set in the test's environment.
  - The escape helper turns `<`, `>`, `&`, `"` and `'` into entities.
  - Through the function's `fetch`: `GET /call` is 200 with the two headers; `POST /call`
    is 405; `GET /health` still answers `{ ok: true }`.
- `assistant/tests/spec36.test.ts`: the main assistant's payload has
  `telephony_settings.supports_unauthenticated_web_calls === true` and still has
  `time_limit_secs`; the care assistant's payload does not have the flag.

### D. Documents

- Root `README.md`, "Try it" table: a row "Talk to it in a browser" with
  `https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com/call`, above the phone number row.
  Known limits: browser calls are open to anyone with the link and spend the account's
  credit; the phone number is still pending.
- `backend/README.md`: the route in the route list.
- `docs/demo-script.md`: where it says to dial the hotline or start a browser call, name the
  `/call` page.
- `docs/architecture.md`: add `GET /call` to the hotline function's box in the component
  diagram, nothing else.

## Not in this spec

Deploying (`telnyx-edge ship`, `assistant/deploy.ts`) and the live check are done by the
reviewer after the commits. Do not ship.

## Done when

`npm test` and `npx tsc --noEmit` pass in `backend/`, the assistant tests and
`assistant/validate.ts` pass, and the work is committed in small commits per `AGENTS.md`.
