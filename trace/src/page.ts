// HTML rendering for the trace timeline. Everything interpolated is escaped
// with escapeHtml(); the page is readable on a phone (viewport, small
// blocks) and auto-refreshes every 3 s for the live demo.

import type { Trace, TraceSpan } from "./trace.ts";
import { inOrder, isFailure, startOffsets } from "./trace.ts";

// The entity strings are built by concatenation so no tool on the way in
// can silently unescape them back into markup.
const AMP = "&" + "amp;";
const LT = "&" + "lt;";
const GT = "&" + "gt;";
const QUOT = "&" + "quot;";
const APOS = "&" + "#39;";

export function escapeHtml(text: string): string {
  let out = "";
  for (const ch of text) {
    if (ch === "&") out += AMP;
    else if (ch === "<") out += LT;
    else if (ch === ">") out += GT;
    else if (ch === '"') out += QUOT;
    else if (ch === "'") out += APOS;
    else out += ch;
  }
  return out;
}

const HEAD = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="3">
<title>Call trace</title>
<style>
  body { font-family: -apple-system, Helvetica, Arial, sans-serif; margin: 12px; color: #1c2333; }
  h1 { font-size: 1.1rem; margin: 0 0 4px; }
  .id { color: #55607a; word-break: break-all; font-size: 0.85rem; margin: 0 0 12px; }
  .note { color: #55607a; font-size: 0.8rem; }
  ol.spans { list-style: none; margin: 0; padding: 0; }
  ol.spans > li { border: 1px solid #d5dbea; border-radius: 8px; padding: 8px 10px; margin-bottom: 8px; }
  ol.spans > li.fail { border-color: #b3261e; background: #fdf2f1; }
  .row { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; font-size: 0.95rem; }
  .offset { color: #55607a; font-variant-numeric: tabular-nums; min-width: 64px; }
  .hop { background: #e8edfb; border-radius: 4px; padding: 0 6px; font-size: 0.8rem; }
  .name { font-weight: 600; word-break: break-all; }
  .outcome { font-size: 0.8rem; }
  .outcome.ok { color: #1b6b3a; }
  .outcome.refused { color: #8a5a00; }
  .outcome.fail { color: #b3261e; font-weight: 700; }
  .dur { color: #55607a; margin-left: auto; font-variant-numeric: tabular-nums; }
  .reason { color: #b3261e; font-size: 0.8rem; margin: 4px 0 0; word-break: break-word; }
  ul.deps { margin: 6px 0 0; padding-left: 4px; list-style: none; font-size: 0.85rem; color: #3c4358; }
  ul.deps li { padding: 1px 0; word-break: break-all; }
  ul.deps li.fail { color: #b3261e; font-weight: 600; }
  .empty { color: #55607a; }
</style>
</head>
<body>
`;

export function renderTracePage(trace: Trace): string {
  const spans = inOrder(trace.spans);
  const offsets = startOffsets(spans);
  const lines = spans.map((span, i) => {
    const failed = isFailure(span);
    const refused = !failed && span.outcome === "refused";
    const kindClass = failed ? ' class="fail"' : refused ? ' class="refused"' : "";
    const deps = span.deps
      .map(
        (dep) =>
          `      <li${dep.outcome !== "ok" ? ' class="fail"' : ""}>${escapeHtml(dep.dep)} &mdash; ` +
          `${escapeHtml(dep.outcome)} &mdash; ${dep.ms} ms</li>`,
      )
      .join("\n");
    const droppedDeps =
      span.deps_dropped !== undefined && span.deps_dropped > 0
        ? `      <li>${span.deps_dropped} more dependencies dropped</li>\n`
        : "";
    const outcomeLabel = failed
      ? `FAIL: ${escapeHtml(span.outcome)}`
      : escapeHtml(span.outcome);
    return (
      `  <li${kindClass}>\n` +
      `    <div class="row">` +
      `<span class="offset">+${offsets[i]} ms</span>` +
      `<span class="hop">${escapeHtml(span.hop)}</span>` +
      `<span class="name">${escapeHtml(span.name)}</span>` +
      `<span class="outcome${failed ? " fail" : refused ? " refused" : " ok"}">${outcomeLabel}</span>` +
      `<span class="dur">${span.duration_ms} ms</span></div>\n` +
      (span.reason !== null
        ? `    <p class="reason">reason: ${escapeHtml(span.reason)}</p>\n`
        : "") +
      (deps !== "" || droppedDeps !== ""
        ? `    <ul class="deps">\n${deps}${droppedDeps}    </ul>\n`
        : "") +
      `  </li>`
    );
  });
  return (
    `${HEAD}<h1>Call trace</h1>` +
    `<p class="id">${escapeHtml(trace.trace_id)}</p>` +
    `<ol class="spans">\n${lines.join("\n")}\n</ol>\n` +
    `<p class="note">${spans.length} ${spans.length === 1 ? "span" : "spans"} &middot; ` +
    `times relative to the first hop &middot; page refreshes every 3 s</p>\n` +
    `</body>\n</html>\n`
  );
}

export function renderUnknownPage(traceId: string): string {
  return (
    `${HEAD}<h1>Call trace</h1>` +
    `<p class="id">${escapeHtml(traceId)}</p>` +
    `<p class="empty">Nothing recorded for this conversation yet. ` +
    `It may not have started; this page refreshes every 3 s.</p>\n` +
    `</body>\n</html>\n`
  );
}

export function renderIndexPage(): string {
  return (
    `${HEAD}<h1>parcel-trace</h1>` +
    `<p class="note">A read-only reference for one call's whole path. ` +
    `The spans live in the shared CallSession actor that the parcel-hotline ` +
    `backend owns; this function only reads them.</p>` +
    `<p class="note">Open <code>/trace/${LT}conversation id${GT}</code> for the ` +
    `timeline, or <code>/trace/${LT}conversation id${GT}.json</code> for the same ` +
    `spans as JSON. Unknown or empty conversations answer 404; a path segment ` +
    `that is not a UUID answers 400.</p>\n` +
    `</body>\n</html>\n`
  );
}

export function renderErrorPage(): string {
  return (
    `${HEAD}<h1>Call trace</h1>` +
    `<p class="empty">The trace store is unreachable right now. ` +
    `This page refreshes every 3 s.</p>\n` +
    `</body>\n</html>\n`
  );
}
