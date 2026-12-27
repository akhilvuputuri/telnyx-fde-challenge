# Project rules for coding agents

This repo is a Telnyx take-home: a voice AI assistant backed by Telnyx Edge Compute
(Functions, KV, Stateful Actors) and a custom MCP server.

- Language: TypeScript, strict mode. Keep dependencies minimal.
- Work only inside this repository. Do not push or delete deployed functions.
- Commit as you go, so the history is an audit trail: one logical change per commit, tests with the code they cover, and
  the tests passing at every commit. Stage files by name (never `git add -A`), and look at `git diff --cached` first.
  Message: a short imperative subject, then why, then the spec number, then this last line, naming the model you run as:
  `Generated-By: telnyx/zai-org/<model> via OpenCode`
- Never rewrite history or discard work: no amend, rebase, reset, stash, checkout or restore. Fix mistakes in a new commit.
- Never print, log, or write API keys or secrets to any file.
- Logging: one JSON object per line on stdout, with at least
  `ts`, `level`, `event`, `request_id`, and `duration_ms` where it applies.
- Edge CLI is `telnyx-edge` (v0.8.0), already authenticated. Docs: append `.md` to any
  page under https://developers.telnyx.com/docs/edge-compute/ to get plain text, or read
  https://developers.telnyx.com/public/llms/compute-full.txt
- Specs live in `specs/`. Do only the spec you are given.
- KV keys may only use `[a-zA-Z0-9-_/=.]` (no colons). KV has no transactions.
- Stateful Actors need a `telnyx.toml` project (`telnyx-edge new-func --actor`), not `func.toml`.
- Verify by deploying and calling the live URL; KV and secrets are not emulated locally.
- When a spec asks for findings, write what you observed (commands, status codes,
  output), and say clearly when something did not work. Do not guess.
- Scratch files go in `runs/tmp/` inside this repo. Never use `/tmp` or any path outside the
  repo: access is rejected and ends the session.
- Keep any single command under 100 seconds. Do not sleep to wait for scale-to-zero.
- In every tool call, pass file paths relative to the repo root (`spikes/spike-mcp/index.ts`), never
  absolute. The absolute path is long and one mistyped character sends the call outside the repo.
