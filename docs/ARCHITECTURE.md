# Architecture of this snapshot

> Hozo is a local-first attention manager. The external world submits attention requests; Hozo maximizes the value of human attention under the user's attention budget. This file maps the implementation — see [ALIGNMENT.md](ALIGNMENT.md) for the short product framing and [ATTENTION-CHARTER.md](ATTENTION-CHARTER.md) for the full model.

## Code map

| Area | Where | Role |
|---|---|---|
| Attention types + pure rules | `src/attention/core/` | Frame/allocation/request/delivery types; routing, policy, autonomy, escrow/merge/distinction |
| Ingest and decision | `src/attention/ingest.ts`, `judge.ts`, `prepare.ts`, `reallocate.ts`, `rejudge.ts`, `outcome-repair.ts` | Normalise judge input, request classification, re-entry, correction and repair |
| Ledger | `src/attention/ledger.ts`, `spans.ts`, `report.ts` | Append-only local records, cost/latency spans, historical views |
| Memory & autonomy | `src/attention/autonomy*.ts`, `learning.ts`, `memory-review.ts`, `regret.ts`, `optimize.ts`, `sentinel*.ts` | User actions → learnt constraints/proposals; autonomy state, calibration holds, review |
| Daemon / hooks | `src/attention/daemon.ts`, `hook-server.ts`, `runtime.ts` | Local loopback daemon, source event intake, scheduling, reply execution, recovery |
| UI / API | `src/attention/ui.ts`, `ui-read-model.ts`, `ui-client.ts`, `observability*.ts` | Authenticated localhost API and desktop web UI; Today/Outside/Observability/Settings |
| Sources | `src/attention/adapters/`, `integrations/`, `integrations/dsh-plugin/` | Codex/Claude/generic adapters; DSH hook + approval/question + reply plugin |
| Shared base | `src/model.ts`, `src/memory/search.ts`, `src/trace/`, `src/usage/`, `src/agent/`, `src/context/` | Model access, BM25 search, trace, usage/cost, agent loop primitives (reused where applicable) |
| Packaging | `electron/`, `scripts/`, `packaging/`, `build/`, `electron-builder.yml` | Windows Electron app, portable package, NSIS installer/uninstaller |

The current attention source is about 72 non-test TS files / 15.7k lines. Splitting it further by responsibility is an explicit maintenance topic; do not do a blind mass move.

## Ingest → allocation

1. A source adapter/normalizer produces a normalised `AttentionRequest` with source identity, class/priority hints, evidence and optional `sourceRef`.
2. `ingestRequest` handles idempotency, duplicate prevention, DSH-burst coalescing, policy/autonomy/memory recall, judge, prepare and ledger writes.
3. The LLM judge is a required semantic classifier for automatic decisions. Its snapshot records class, priority, form, rationale, confidence, cost/latency span, and (for new records) whether it came from a real model.
4. **Model readiness gate**: if Judge and Prepare are not both configured as usable real models, no A_attn autonomy capability is offered. There is no keyword/phrase fallback that silently absorbs or rejects a request; the request is presented to the human instead and window gating is bypassed for that unjudged presentation.
5. A source-backed action is separate from a local acknowledgement. Ordinary items never pretend to send anything to a source.

## Allocation and surface

- `Allocation` records disposition (`accept/reject/return/absorb`), release, execution, form, visibility, priority, window, policy reference, authority and reason.
- A "six-line bridge" explains what is happening, why, who has authority, and what happens by default; the original raw fields are retained and accessible.
- `surface-state.ts` classifies units into now/focus, glance, upcoming (waiting for window), missed, paused by Hozo, deferred by user, digest, handled, closed or needs-repair. For absorbed outcomes, `visibility=absorbed` means no attention is delivered; wording must not suggest a scheduled delivery.
- `urgent` is an allocation override rather than a separate channel: deadline-class, irreversible, or near-deadline requests are accepted as `urgent` and may cross a normal window (but never `never`).
- User actions append events; they never silently rewrite history. Repairs/rejudges append new revisions.

## Source writeback and receipts

### DSH

- The in-DSH plugin (`integrations/dsh-plugin/index.js`) observes `session/event` and posts turn ends; with explicit opt-in it also answers approval/question requests.
- For replies, Hozo keeps a durable reply outbox in the ledger. The plugin polls bearer-protected loopback endpoints, then calls the public DSH Host service `ctx.sessionController.prompt(...)` with a stable `requestId`.
- `submitted` is the local record; `accepted` means DSH admitted the prompt (not that it finished). The plugin reports `user/message.source.rpcId` on the next `turn/end`; Hozo marks `completed` only after a completed turn. Timeouts/unconfirmed are not retried with the same id (DSH would only return accepted again).

### Claude Code CLI

- Claude hooks/transcript Stop items carry a `sourceRef` with session/bwd (or transcript identity).
- An explicit user-clicked reply creates a Claude reply record and spawns the installed `claude.exe` with a guarded one-shot resume: `--resume <session> -p --output-format stream-json --verbose --permission-mode manual --permission-prompts none`, prompt text over stdin, `shell:false`, no bypass/fork/background flags.
- The runner checks the session is not live via `claude agents --json` where available, uses a per-session lock, validates init/result `session_id`, result success and exit code before marking `succeeded`. There is no Claude idempotency key, so timeouts/EOF/restart are `unconfirmed` and never auto-retried.

### AgentOS / Codex / generic

- AgentOS has no public writeback API here; Hozo only shows read-only handoff and does not invent a decision route.
- Codex support is read-only transcript ingestion in this snapshot.
- Generic JSON/JSONL sources are read-only inputs.

## Local data and security

- Data lives under `attention/` in a source checkout or `~/.hozo/attention` in the packaged app; `.env` and `hozo.config.json` hold private configuration.
- UI/API endpoints require local bearer tokens; hook endpoints require the hook bearer token; both bind loopback by default.
- No telemetry, no cloud sync. The only outbound user content is what a source transport sends on an explicit action (or normal model API calls).
- This is not hardened for untrusted networks; do not share ports, tokens, or exported data folders.

## Testing

- `pnpm exec tsc --noEmit -p tsconfig.json`
- Sequential test command in CONTRIBUTING (use single concurrency on Node 24 on Windows to avoid test-runner IPC flakiness).
- The code includes executable specs for policy/autonomy gates, DSH/Claude reply state machines, ledger/surface classification, UI real-DOM checks and fresh-context quality gates.

APIs evolve in a local-first prototype; the tests and typed types are the current contract. If a doc disagrees with a runtime invariant, treat the code/tests and issue discussion as the source of truth and open a docs fix.
