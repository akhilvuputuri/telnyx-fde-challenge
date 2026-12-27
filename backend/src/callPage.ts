// The GET /call page: static HTML with the Telnyx browser widget, so a
// reviewer can reach the hotline assistant with a microphone instead of a
// phone number. Nothing from the request ever enters the page — it is built
// from the seed table and the constants below, and every value that comes
// from the seed goes through the escape helper.

import { SEEDS, findSeed, statusPhrase } from "./seed.ts";

// The deployed main assistant: the widget connects straight to it.
export const HOTLINE_ASSISTANT_ID = "assistant-ed1b372a-1026-4b09-9ff2-f08d057df279";

// The widget build the page loads: pinned so a new release cannot break the
// page silently.
export const WIDGET_VERSION = "0.37.0";

const STATUS_PAGE_URL = "https://parcel-watchdog-eebcedfb-3.telnyxcompute.com";
const REPO_URL = "https://github.com/akhilvuputuri/telnyx-fde-challenge";

const HTML_ENTITIES: Record<string, string> = {
  "&": "&" + "amp;",
  "<": "&" + "lt;",
  ">": "&" + "gt;",
  '"': "&" + "quot;",
  "'": "&" + "#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ENTITIES[ch]!);
}

function seedRows(): string {
  return SEEDS.map(
    (seed) =>
      `<tr><td>${escapeHtml(seed.tracking_number)}</td>` +
      `<td>${escapeHtml(seed.postcode)}</td>` +
      `<td>${escapeHtml(statusPhrase(seed.status))}</td></tr>`,
  ).join("\n");
}

function tryListItems(): string {
  const demo = findSeed("MP1003")!;
  const wrong = findSeed("MP1006")!;
  return [
    `<li><strong>Move a delivery.</strong> Say: parcel ` +
      `${escapeHtml(demo.tracking_number)}, postcode ` +
      `${escapeHtml(demo.postcode)}, pick a time, say yes, ` +
      `then say goodbye.</li>`,
    `<li><strong>A wrong postcode.</strong> Say: parcel ` +
      `${escapeHtml(wrong.tracking_number)} with postcode ` +
      `111111, then ask to speak to a person.</li>`,
    `<li><strong>Opening hours.</strong> Ask what the opening hours are.</li>`,
  ].join("\n");
}

export function callPageHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Merlion Parcel hotline: talk to it</title>
<style>
body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0 auto; max-width: 36rem; padding: 1.2rem 1rem 3rem; line-height: 1.55; color: #1c1c1e; }
h1 { font-size: 1.35rem; margin: 0.2rem 0 0.6rem; }
h2 { font-size: 1.05rem; margin: 1.6rem 0 0.4rem; }
p { margin: 0.5rem 0; }
ol, ul { padding-left: 1.2rem; margin: 0.5rem 0; }
li { margin: 0.35rem 0; }
table { border-collapse: collapse; width: 100%; margin: 0.5rem 0; }
th, td { border: 1px solid #c9c9cf; padding: 0.35rem 0.55rem; text-align: left; font-size: 0.92rem; }
th { background: #f0f0f3; }
.muted { color: #555; font-size: 0.9rem; }
</style>
</head>
<body>
<h1>Merlion Parcel hotline: talk to it</h1>
<p>This is a demonstration: every parcel below is made up. The call is
recorded by Telnyx, it uses your microphone, and headphones help.</p>
<h2>How to start</h2>
<p>Press the call button at the bottom right, allow the microphone when the
browser asks, and wait for the opening notice to finish.</p>
<h2>Three things to try</h2>
<ol>
${tryListItems()}
</ol>
<h2>The six test parcels</h2>
<table>
<tr><th>Tracking number</th><th>Postcode</th><th>State</th></tr>
${seedRows()}
</table>
<p>The first answer after a hand-over to the care desk can take about
8 seconds.</p>
<p class="muted">Live status: <a href="${escapeHtml(STATUS_PAGE_URL)}">${escapeHtml(STATUS_PAGE_URL)}</a><br>
This repository: <a href="${escapeHtml(REPO_URL)}">README</a></p>
<telnyx-ai-agent agent-id="${escapeHtml(HOTLINE_ASSISTANT_ID)}"></telnyx-ai-agent>
<script async src="https://unpkg.com/@telnyx/ai-agent-widget@${WIDGET_VERSION}"></script>
</body>
</html>
`;
}
