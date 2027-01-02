English | [简体中文](README.zh-CN.md)

# Hozo

> **Hozo is a local-first attention manager.** The external world submits attention requests; Hozo maximizes the value of human attention under your attention budget — deciding what deserves attention, when, and in what form.

Hozo sits between the people/agents/tools that request your attention and your own limited attention. Sources submit attention requests; Hozo reads your **Frame** (goals, boundaries, windows, budget), uses an LLM judge + a prepared context, and records whether each request should be accepted, deferred, pushed back, or absorbed. Important decisions carry context and evidence instead of a raw notification.

This is an early **public preview** (Windows desktop first). It is not production-hardened, not a general agent framework, and not a model router.

**Real demo:** [Claude Code permission request → Hozo → source receipt](docs/demo/README.md) — Magpie routes models, Hozo routes attention. Includes a 2-minute narrated video, real screenshots and ledger evidence.

## What is in the current snapshot

- **Frame → judge → prepare → allocation**: user-defined boundaries and attention windows; LLM judge/prepare; six-line decision reasoning; readable prepared conclusions.
- **Local, inspectable ledger**: every request, judgement, allocation, distinction/prepared context, user action and receipt is appended to a local JSONL ledger. No telemetry, no cloud sync.
- **Source integrations**
  - **DSH**: incoming session events + real approvals/questions and **real replies** through an opt-in host plugin (DSH `sessionController.prompt`, idempotent request id, receipt tied to turn end).
  - **Claude Code CLI**: incoming hooks/transcripts + **real reply** via a guarded headless `claude.exe --resume` turn, with explicit permission flags and result verification. AskUserQuestion questions can be answered through `PreToolUse`/`PostToolUse` hooks (matcher `AskUserQuestion` only): Hozo returns answers only after a complete user answer; a matching `PostToolUse` with the same `session_id + tool_use_id` and identical `tool_response.answers` is recorded as static evidence `tool-executed` (the source tool ran with those answers — not an approval ack, model adoption or task completion).
  - **Codex (approval + structured-question + reply slices)**: read-only transcript observation plus attach-only shared app-server cards. Approvals (`item/commandExecution/requestApproval` / `item/fileChange/requestApproval`): explicit user allow-once/reject maps to `accept`/`decline`, settled only by the matching `item/completed` result (never by `serverRequest/resolved` alone). Structured questions (`item/tool/requestUserInput`, Plan mode or Default with `default_mode_request_user_input`): only visible, non-secret, option-bearing questions are claimed; the user answers explicitly (one option, or custom text only when the source sets `isOther:true`) and Hozo writes `{answers:{questionId:{answers:[value]}}}` to the same JSON-RPC id. Codex emits no `item/completed` for questions, so Hozo records only `submitted` and then an honest unconfirmed `timeout` (`codex-answer-unconfirmed`) or `returned_to_source` — never answer adoption or task success. Hozo never starts/stops the Codex daemon, never changes Codex config/mode and never auto-answers; `isSecret` questions are not claimed. Replies (`reply` partial): only real Codex transcript turn-end cards (`task_complete` / `turn_aborted`) are reply targets; Hozo reads the rollout `session_meta.payload.id` as the app-server `thread.id` (legacy cards without it need a unique live `thread.sessionId` mapping, otherwise fail closed), requires the source enabled + a live Hozo attachment, confirms the thread is idle with read-only `thread/read` (calling `thread/resume` only to load/subscribe an existing not-loaded thread, never `thread/start`) and sends exactly one user-text `turn/start`. Codex 0.179.0 merges `turn/start` input into an active turn instead of rejecting it, so an active thread is refused before sending; Hozo never uses `turn/steer`, a queue or `clientUserMessageId` as an idempotency key. The durable `codex_reply` record moves `submitting → running → succeeded` only when the matching `turn/completed` (`threadId+turnId`, status `completed`) arrives; `failed`/`interrupted` turns fail, and timeouts, connection loss, daemon shutdown/restart, source disabled mid-flight, unknown status or a returned turn id already observed before the request become `unconfirmed` and are never auto-retried. Only failures proven to happen before any turn started (not attached, source disabled, active thread, mapping/read failure, explicit RPC rejection) are retryable by an explicit user action with the same `replyId` and text. `succeeded` means only that the new turn ended — not verified delivery, not model adoption and not a source receipt.
  - Generic JSON/JSONL sources; AgentOS read-only decision handoff (no writeback API is faked).
- **Default trust path**: a complete `general` Frame preset works without authoring the full contract first (specific/hand-authored Frames remain untouched). When Judge/Prepare or the Frame is not ready, non-blocking source events are held as unprocessed audit records — no deterministic `now` allocation, prepared draft or attention card — while blocking approvals/questions stay with the native source UI. Once ready, the daemon evaluates a bounded batch and advances held items into the normal lifecycle (legacy held is adopted by appending a new revision + `held_transition`; failures become visible anomaly records). Explicit release/archive remain available.
- **Autonomy with boundaries**: levels 0–3; default level 3 only when usable **both Judge and Prepare** models are configured. `actionGrants` starts empty, so source actions still require an explicit per-capability grant. A missing/mock/invalid model setup disables Hozo's judgment layer and holds source events instead of applying deterministic rules. Model config is discovered user-first (`~/.hozo` or `HOZO_HOME`), then install/exe-directory fallback; explicit `HOZO_CONFIG` pins the path.
- **Calibration & learning**: pull-now / ignore / defer / edit / undo actions feed local memory; capability-scoped holds, proposals and review; no hidden prompt injection of memories as facts.
- **Observability + guidance**: Today / Outside / Observability / Settings; model-readiness onboarding (0/2 → 2/2), judge/prepare spans, routing reasons, cost/latency/history.
- **Windows x64 packaging**: portable build + NSIS installer; uninstall leaves local history by default and offers an explicit delete-data option.
- **macOS arm64 developer preview**: v1.1.0 ships CLI + local Web bundle (no Electron GUI) with env-key model auth; built and tested on GitHub-hosted macOS 15 arm64 CI (full sequential suite, real Chrome DOM tests and first-run smoke). See [docs/MAC-PREVIEW.md](docs/MAC-PREVIEW.md). A clean manual Mac first-run, real-Mac interactive Electron GUI/Keychain/tray/login-item validation and Developer ID signing/notarization are not yet done.
- **macOS Electron alpha build path (unreleased)**: `pnpm package:mac-alpha` builds an ad-hoc-signed arm64 `Hozo.app`/zip; macOS CI verifies the bundle/signature and runs the packaged app with isolated HOME, screenshot and clean daemon stop. It is not Developer ID-signed/notarized, not in the public Release, and not a substitute for real-Mac interactive GUI acceptance. See [docs/MAC-PREVIEW.md](docs/MAC-PREVIEW.md).

A "what works vs limits" status is in **Known limitations** below. Design notes for contributors:

- [Alignment brief](docs/ALIGNMENT.md) — one-page reading of the core idea and common misreadings
- [Attention Charter](docs/ATTENTION-CHARTER.md) — product boundary, value model, allocation and six-line bridge
- [Record model](docs/RECORD-MODEL.md) — Distinction / Decision / Log
- [Frame & Diff](docs/FRAME-AND-DIFF.md) — runtime Frame concepts and assumptions
- [Architecture](docs/ARCHITECTURE.md) — code map, data flow, source writeback and receipts
- [Quality gates](docs/QUALITY-GATES.md) — how changes are verified (fresh-context review, positive controls, real-use lens)
- [User guide](docs/USER-GUIDE.md) — installation, model setup, sources, Frame, troubleshooting
- [macOS developer preview](docs/MAC-PREVIEW.md) — CLI + local Web preview plus unreleased Electron alpha packaging/smoke, tested on macOS arm64 CI
- [Frame example](attention/examples/work.example.md) — attention template

## Quick start (Windows)

Requirements: Windows 10/11, Node.js 22 LTS (recommended), pnpm 12.

```bash
pnpm install
pnpm app
```

First run:

1. Save your Frame (goal, done criteria, boundaries).
2. Go to **Settings → Model**. Configure **Judge** and **Prepare** — both need a real model + API key. A mock or missing stage does not count (0/2 → 2/2). "Ready" means configured (configuration gate), not connectivity — use the model tests to check reachability.
3. Connect a source in Sources. DSH and Claude Code CLI require local hook/plugin setup; see the in-app panels or [User Guide](docs/USER-GUIDE.md).

For a local model key, copy `.env.example` to `.env` and fill it (never commit `.env`). `~/.hozo` (packaged app) / `attention/` (source checkout) hold private local data and are gitignored.

Useful commands:

```bash
pnpm exec tsc --noEmit -p tsconfig.json
pnpm attention version
pnpm attention digest
pnpm attention inbox
pnpm attention trace --id <request-id>
pnpm package:portable
```

The sequential full test command is in [CONTRIBUTING.md](CONTRIBUTING.md). The suite runs files one at a time and uses a fixed test clock so scheduled review sentinels do not make results depend on the day.

## Architecture in one minute

```text
sources / hooks / adapters
        │  normalised AttentionRequest
        ▼
ingest → judge/prepare → policy + autonomy + memory → allocation
        │                                  │
        ▼                                  ▼
   ledger (append-only)             surface (Today / Outside)
        │                                  │
        └─ observation/trace ←── UI / API / CLI
        │
        └─ approvals / questions / replies → source receipt
```

The implementation is layered under `src/attention/`: `core` (pure rules/types), `application` (judgment, allocation, memory/autonomy, runtime), `adapters` (sources, replies, model), `infrastructure` (ledger, spans, paths), and `transport` (daemon, hooks, UI); import boundaries are enforced by tests.

The deterministic rules only cover mechanics, idempotency, budgets and safety gates. Semantic classification is an LLM judge; when Judge/Prepare is not configured (or the Frame is still a placeholder), Hozo does not pretend to be ready and does not turn source events into attention requests — they are held as unprocessed records and advanced by A_hozo after readiness (Judge/Prepare evaluation, automatic release into the normal surface; legacy rows adopted via appended revisions/transitions; failures surfaced as needs-repair anomaly records). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for modules and failure semantics.

## Known limitations / honest status

- **Windows x64 primary**; a macOS arm64 CLI + local Web developer preview is built and tested in GitHub Actions `macos-15` CI (full sequential suite, real Chrome DOM tests, first-run smoke, and an ad-hoc-signed Electron alpha package plus packaged-app smoke). Linux package/test workflows are not verified.
- **Manual validation scope**: Windows packaging and clean-profile checks have been run manually on one Windows machine; macOS CI runs on GitHub-hosted runners, but a clean manual first-run on a physical Mac, interactive Electron GUI/CUA, cross-machine manual install and external-user acceptance remain unverified. The Mac Electron alpha is neither Developer ID-signed/notarized nor publicly released.
- **Not production-hardened**: localhost UI/hooks, local bearer tokens, no multi-user or network exposure. Do not expose Hozo's ports to untrusted networks.
- **Source scope**: DSH and Claude Code CLI have real reply paths; AgentOS is read-only because it exposes no public decision writeback API; Codex has transcript observation plus real attach-only shared app-server command/file-change approval writeback, structured-question answers and transcript turn-end replies (partial; `succeeded` means only the correlated new turn ended; independent receipts remain unsupported; question adoption and reply adoption are unconfirmed); Feishu ingestion remains a normalizer/fixture pending live wiring.
- **No unified adapter marketplace yet**: DSH, Claude, and Codex still use separate transports. The read-only capability matrix manifest (`src/attention/core/source-capabilities.ts`, surfaced in `/api/status.sourceCapabilities`, `pnpm attention sources capabilities [--json]`, and Settings → Sources) states each source's observe/approval/question/reply/receipt support, setup requirements (including DSH per-capability opt-ins, Codex transcript path existence for observe plus a running shared app-server control socket and a live Hozo attachment for approval and question, and Claude CLI existence/version ≥ 2.1.259), evidence level, and host limits. Codex approval is `partial` and attach-only with first-responder-wins and `serverRequest/resolved` not success; Codex question is `partial` with evidence type `request-resolved` (no `item/completed`, resolved only clears the pending request and never proves answer adoption), `experimentalApi` declaration, Plan/Default-feature mode prerequisite that Hozo cannot confirm and never changes, `isSecret` fail-closed non-claim, single-answer/`isOther` custom gating, and no answer-adoption/delivery proof. Codex reply is also `partial` with requirements source-enabled + control socket + live attachment and static evidence `turn-outcome` (the real `turn/completed` for the same threadId+turnId as the turn/start response: only "the turn ended", never delivery, verification or adoption); its limits cover transcript-turn-end-only targeting, existing-thread-only (no `thread/start`), explicit user action, the non-atomic idle check (0.179.0 merges `turn/start` into an active turn; Hozo refuses before sending and never steers or queues), no auto-retry (pre-send failures only, with the same replyId+text), immutable text, unconfirmed on any uncertainty and turn-outcome-is-not-delivery; receipt remains unsupported. The matrix marks approval/question/reply available only when the daemon reports a live attachment; it is presentation-only and a unified writeback protocol/marketplace is still future work.
- **Structure**: `src/attention` is layered into core, application, adapters, infrastructure, and transport under enforced import boundaries; outer `src/model`, `src/memory/search`, `src/trace`, `src/usage`, and the agent loop are reused — not a second implementation of everything.
- **Receipts**: an `accepted` receipt is not success. DSH completion is tied to a later turn end; Claude completion is tied to a validated stream-json result row. Claude AskUserQuestion answers start as `submitted`; only a matching same-process PostToolUse inside the 5-minute answer-evidence window upgrades them to `succeeded` with a `tool_executed` receipt (never after TTL expiry/daemon restart or on mismatch/missing evidence), and that receipt says only that the source tool executed with the answers — not model adoption or task completion. Timeout/unknown is shown as unconfirmed and is never retried automatically. Claude AskUserQuestion works in the interactive TUI; non-interactive `-p` runs need a permission host (e.g. `--permission-prompt-tool`, removed by `--permission-prompts none`), subagents do not offer it, and Hozo does not change Claude launch arguments. Codex approvals start as `submitted` after the accept/decline write reaches the connection and settle only from a matching `item/completed` status (`codex-approved-item-completed` = the source ran the approved item, not task delivery; `codex-declined-item-declined` = the source declined it); opposite/failed statuses, turn end without the item, connection loss and the explicit outcome TTL are recorded as failed/timeout or unconfirmed, never success, and `serverRequest/resolved` merely clears the pending request. A submitted Codex approval left by a previous daemon process is settled on restart (and by the generic sweep fallback) to `timeout` + `codex-outcome-unconfirmed` so its card closes and archive is unblocked, never promoted to success. Codex structured-question answers follow the same honesty: after the write succeeds Hozo records `submitted` with verb `answer`, by `user`, a content-free `choice` and no receipt; `serverRequest/resolved` (or turn end, connection loss, the explicit outcome TTL or a daemon restart) settles it to `timeout` + `codex-answer-unconfirmed` (or `returned_to_source` when no answer was written: `codex-question-cleared`, `codex-answer-not-submitted`, `codex-connection-lost`). Answer text is never written to the ledger/summary/evidence/log/error; a real host may consume the answers in its next model round, but Hozo cannot observe that and never claims the model adopted them. Codex replies follow the same honesty: `succeeded` only means the correlated new turn reported `turn/completed` with status `completed` (the UI label says "turn ended; not proof the work was delivered or verified"); `failed`/`interrupted` turns are `failed`, and `unconfirmed` records (timeout, disconnect, restart, source disabled mid-flight, unknown status, merged input) are terminal and never auto-retried. Reply text is user-authored and stored on the reply record like DSH/Claude replies; approval/question answer payloads are never mixed into it.
- **No telemetry / no cloud sync**; local data stays on disk unless you explicitly send a source reply.
- **Unsigned local installers**: NSIS and portable builds have no code-signing certificate by default, so Windows may show a SmartScreen warning. Sign release artifacts before distributing them outside the preview channel.
- Some historical design documents are intentionally archived outside this public snapshot. Links inside older drafts may mention private notes unavailable here.

## Contributing and security

- [CONTRIBUTING.md](CONTRIBUTING.md) — setup, test commands, scope rules, good first areas.
- [Issue forms](https://github.com/JankinLee/hozo/issues/new/choose) — bug reports, feature requests, macOS first-run feedback, and source adapter proposals. English and Chinese welcome; never include secrets, personal paths, or private ledger content.
- [SECURITY.md](SECURITY.md) — local security model and private vulnerability reporting.
- [CHANGELOG.md](CHANGELOG.md) — public preview changes.
- License: [Apache-2.0](LICENSE) · copyright 2026 Hozo contributors · see [NOTICE](NOTICE).

Pull requests are welcome. Please start with a small issue for new source-writeback behavior or major refactors; never include keys, personal paths, ledger data, or session transcripts.
