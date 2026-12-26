import type { StatusPayload } from "./state.ts";

const AMP = String.fromCharCode(38);
const REPLACEMENTS: Record<string, string> = {
  [AMP]: AMP + "amp;",
  ["<"]: AMP + "lt;",
  [">"]: AMP + "gt;",
  ['"']: AMP + "quot;",
  ["'"]: AMP + "#39;",
};

export function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (ch) => REPLACEMENTS[ch] ?? ch);
}

const CSS = `body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f4f6f8;color:#1c2733;line-height:1.5}
main{max-width:720px;margin:0 auto;padding:16px}
h1{font-size:1.2rem;margin:0 0 4px}
.meta{color:#51616f;font-size:.85rem;margin-bottom:12px}
.badge{display:inline-block;padding:4px 14px;border-radius:999px;color:#fff;font-weight:600}
.badge.up{background:#1e7e34}.badge.down{background:#c0392b}.badge.stale{background:#95640c}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px;margin:14px 0}
.card{border:1px solid #d6dee5;border-radius:10px;padding:10px 12px;background:#fff}
.card h2{font-size:1rem;margin:0 0 6px}
.state{font-weight:700}
.state.up{color:#1e7e34}.state.down{color:#c0392b}
.row{display:flex;justify-content:space-between;gap:8px;font-size:.9rem}
.reason{font-size:.85rem;color:#7a2e22;margin-top:4px;word-break:break-word}
table{width:100%;border-collapse:collapse;font-size:.85rem;background:#fff}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #e2e8ee;vertical-align:top}
th{color:#51616f;font-weight:600}
footer{margin-top:14px;color:#697a89;font-size:.8rem}
h2.section{font-size:1rem;margin:18px 0 8px;color:#374754}`;

function minutesSeconds(ms: number | null): string {
  if (ms === null) return "";
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

export function renderStatusPage(p: StatusPayload): string {
  const esc = escapeHtml;
  const overallBadge = p.overall === "up"
    ? `<span class="badge up">${esc(p.overall)}</span>`
    : `<span class="badge down">${esc(p.overall)}</span>`;
  const staleBadge = p.stale ? `<span class="badge stale">stale</span>` : "";
  const armedText = p.armed ? "armed" : "not armed";
  const checks = Object.entries(p.checks)
    .map(([name, check]) => {
      const stateText = `<span class="state ${esc(check.state)}">${esc(check.state)}</span>`;
      const outcome = check.last_outcome === null ? "unknown" : check.last_outcome;
      const latency = check.last_latency_ms === null ? "unknown" : `${check.last_latency_ms} ms`;
      const rows = [
        `<div class="row"><span>last result</span><span>${esc(outcome)}</span></div>`,
        `<div class="row"><span>latency</span><span>${esc(latency)}</span></div>`,
        `<div class="row"><span>fail / pass streak</span><span>${esc(check.consecutive_failures)} / ${esc(check.consecutive_passes)}</span></div>`,
        `<div class="row"><span>last status</span><span>${esc(check.last_http_status === null ? "unknown" : String(check.last_http_status))}</span></div>`,
      ];
      const reason = check.last_reason === null
        ? ""
        : `<div class="reason">reason: ${esc(check.last_reason)}</div>`;
      return `<div class="card"><h2>${esc(name)}</h2><div class="row"><span>state</span>${stateText}</div>${rows.join("")}${reason}</div>`;
    })
    .join("\n");
  const incidentRows = p.incidents
    .map((incident) => {
      const ended = incident.ended ?? "ongoing";
      const duration = incident.duration_ms === null ? "ongoing" : minutesSeconds(incident.duration_ms);
      const alertsSent = incident.recovery_alert_sent === null
        ? `${incident.alert_sent ? "sent" : "not sent"}`
        : `down ${incident.alert_sent ? "sent" : "not sent"}, recovery ${incident.recovery_alert_sent ? "sent" : "not sent"}`;
      return `<tr><td>${esc(incident.check)}</td><td>${esc(incident.started)}</td><td>${esc(ended)}</td><td>${esc(duration)}</td><td>${esc(alertsSent)}</td><td>${esc(incident.reason ?? "")}</td></tr>`;
    })
    .join("\n");
  const incidentsTable = p.incidents.length === 0
    ? `<p>None recorded.</p>`
    : `<table><tr><th>check</th><th>started</th><th>ended</th><th>duration</th><th>alerts</th><th>reason</th></tr>${incidentRows}</table>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="10"><title>Parcel hotline watchdog</title><style>${CSS}</style></head>
<body><main>
<h1>Parcel hotline watchdog</h1>
<div class="meta">${overallBadge} ${staleBadge}<br>
target: ${esc(p.target)}<br>
${esc(armedText)} · started: ${esc(p.started_at ?? "never")}<br>
last tick: ${esc(p.last_tick_at ?? "never")} · next tick: ${esc(p.next_tick_at ?? "unknown")} · checks every 20 s</div>
<div class="grid">
${checks}
</div>
<h2 class="section">Incidents (most recent first)</h2>
${incidentsTable}
<footer>Refreshed every 10 s. status.json: 200 when up and fresh, 503 when down or stale.</footer>
</main></body></html>`;
}
