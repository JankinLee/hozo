English | [简体中文](README.zh-CN.md)

# Hozo

> **Hozo is a local-first attention manager.** The external world submits attention requests; Hozo maximizes the value of human attention under your attention budget — deciding what deserves attention, when, and in what form.

Hozo sits between the people/agents/tools that request your attention and your own limited attention. Sources submit attention requests; Hozo reads your **Frame** (goals, boundaries, windows, budget), uses an LLM judge + a prepared context, and records whether each request should be accepted, deferred, pushed back, or absorbed. Important decisions carry context and evidence instead of a raw notification.

This is an early **public preview** (Windows desktop first). It is not production-hardened, not a general agent framework, and not a model router.

## What is in the current snapshot

- **Frame → judge → prepare → allocation**: user-defined boundaries and attention windows; LLM judge/prepare; six-line decision reasoning; readable prepared conclusions.
- **Local, inspectable ledger**: every request, judgement, allocation, distinction/prepared context, user action and receipt is appended to a local JSONL ledger. No telemetry, no cloud sync.
- **Source integrations**
  - **DSH**: incoming session events + real approvals/questions and **real replies** through an opt-in host plugin (DSH `sessionController.prompt`, idempotent request id, receipt tied to turn end).
  - **Claude Code CLI**: incoming hooks/transcripts + **real reply** via a guarded headless `claude.exe --resume` turn, with explicit permission flags and result verification.
  - Generic JSON/JSONL sources; read-only Codex transcript adapter; AgentOS read-only decision handoff (no writeback API is faked).
- **Autonomy with boundaries**: levels 0–3; default level 3 only when usable **both Judge and Prepare** models are configured. `actionGrants` starts empty, so source actions still require an explicit per-capability grant. A missing/mock/invalid model setup disables A_attn and presents requests directly to you instead of applying deterministic rules.
- **Calibration & learning**: pull-now / ignore / defer / edit / undo actions feed local memory; capability-scoped holds, proposals and review; no hidden prompt injection of memories as facts.
- **Observability + guidance**: Today / Outside / Observability / Settings; model-readiness onboarding (0/2 → 2/2), judge/prepare spans, routing reasons, cost/latency/history.
- **Windows x64 packaging**: portable build + NSIS installer; uninstall leaves local history by default and offers an explicit delete-data option.

A "what works vs limits" status is in **Known limitations** below. Design notes for contributors:

- [Alignment brief](docs/ALIGNMENT.md) — one-page reading of the core idea and common misreadings
- [Attention Charter](docs/ATTENTION-CHARTER.md) — product boundary, value model, allocation and six-line bridge
- [Record model](docs/RECORD-MODEL.md) — Distinction / Decision / Log
- [Frame & Diff](docs/FRAME-AND-DIFF.md) — runtime Frame concepts and assumptions
- [Architecture](docs/ARCHITECTURE.md) — code map, data flow, source writeback and receipts
- [Quality gates](docs/QUALITY-GATES.md) — how changes are verified (fresh-context review, positive controls, real-use lens)
- [User guide](docs/USER-GUIDE.md) — installation, model setup, sources, Frame, troubleshooting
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

The deterministic rules only cover mechanics, idempotency, budgets and safety gates. Semantic classification is an LLM judge; when Judge/Prepare is not configured, Hozo does not pretend to have A_attn capability — requests are presented to the human. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for modules and failure semantics.

## Known limitations / honest status

- **Windows x64 primary**; macOS/Linux package/test workflows are not verified.
- **Not production-hardened**: localhost UI/hooks, local bearer tokens, no multi-user or network exposure. Do not expose Hozo's ports to untrusted networks.
- **Source scope**: DSH and Claude Code CLI have real reply paths; AgentOS is read-only because it exposes no public decision writeback API; Codex is read-only; Feishu ingestion remains a normalizer/fixture pending live wiring.
- **No unified adapter marketplace yet**: DSH and Claude have separate transports; a common manifest/capability protocol is future work.
- **Structure debt**: `src/attention` still contains many application/transport modules in one directory; a responsibility-based split (core / application / adapters / transport) is planned. Outer `src/model`, `src/memory/search`, `src/trace`, `src/usage`, and the agent loop are reused — not a second implementation of everything.
- **Receipts**: an `accepted` receipt is not success. DSH completion is tied to a later turn end; Claude completion is tied to a validated stream-json result row. Timeout/unknown is shown as unconfirmed and is never retried automatically.
- **No telemetry / no cloud sync**; local data stays on disk unless you explicitly send a source reply.
- **Unsigned local installers**: NSIS and portable builds have no code-signing certificate by default, so Windows may show a SmartScreen warning. Sign release artifacts before distributing them outside the preview channel.
- Some historical design documents are intentionally archived outside this public snapshot. Links inside older drafts may mention private notes unavailable here.

## Contributing and security

- [CONTRIBUTING.md](CONTRIBUTING.md) — setup, test commands, scope rules, good first areas.
- [SECURITY.md](SECURITY.md) — local security model and private vulnerability reporting.
- [CHANGELOG.md](CHANGELOG.md) — public preview changes.
- License: [Apache-2.0](LICENSE) · copyright 2026 Hozo contributors · see [NOTICE](NOTICE).

Pull requests are welcome. Please start with a small issue for new source-writeback behavior or major refactors; never include keys, personal paths, ledger data, or session transcripts.
