# Contributing to Hozo

Thanks for helping. Hozo is an early-stage, local-first attention manager. Please keep changes small, testable, and explicit about permissions and receipts.

Before proposing behavior or reviewing an issue, read [docs/ALIGNMENT.md](docs/ALIGNMENT.md) (one page) and [docs/ATTENTION-CHARTER.md](docs/ATTENTION-CHARTER.md). The core objective: **the external world submits attention requests; Hozo maximizes the value of human attention under the user's attention budget.**

## Setup

- Windows 10/11 x64 (primary), or macOS arm64 for the CLI/Web developer preview; Node.js 22+ and pnpm 12
- `pnpm install`
- Copy `.env.example` to `.env` only if you need a real model key locally. Never commit `.env`, `hozo.config.json`, `attention/` user data or screenshots with real input.
- On macOS, prefer the environment variable or user `~/.hozo/.env` for the released CLI/Web preview. The macOS Keychain backend is experimental and not verified on a physical Mac. The Electron alpha is built from main with `pnpm package:mac-alpha` (ad-hoc signed, not notarized) and is not in the public release; see [docs/MAC-PREVIEW.md](docs/MAC-PREVIEW.md).

## Checks before a PR

1. `pnpm exec tsc --noEmit -p tsconfig.json`
2. Sequential full tests: `pnpm test:suite` (Windows, or macOS arm64 with Chrome available; CI also runs macOS-specific checks and the packaged Electron smoke).
3. If you touched UI or user-visible copy, run the relevant `ui.spec.ts` real Chrome checks and include zh/en impact.
4. Packaging changes: run applicable Windows portable/NSIS checks, the macOS CLI/Web preview build (`pnpm package:mac-preview`), or the unreleased Electron alpha build/smoke (`pnpm package:mac-alpha`, `pnpm smoke:electron-mac`; macOS with Xcode Command Line Tools). CI packaging/smoke is not a substitute for real-Mac manual GUI acceptance.
5. Do not include real credentials, personal paths, private ledgers or session transcripts.

## Scope and design rules

- Hozo manages human attention; it is not an agent runtime or model router. Keep external agents out of Hozo's core.
- Coding-agent approvals, clarification questions and blocked sessions are first-class AttentionRequests. They still go through allocation — do not assume every pending request should become an always-on fast path.
- A_attn (Judge + Prepare + allocation) is the judgment layer; deterministic state machines and transports cover execution, idempotency and receipts only. Read the model-readiness gate in the Charter before changing routing or autonomy.
- Treat skills and source-side ask conventions as indirect source shaping, not as an enforceable protocol. Shared behavior belongs behind one canonical contract.
- Respect the user's Frame: never auto-change frame semantics, never hide missing authority, never claim a source action succeeded without a receipt.
- Real source writeback (DSH / Claude) requires an explicit user action; do not expose automatic send through autonomy or actionGrants.
- New source adapters should declare capabilities honestly (observe / approval / question / reply) and fail closed when the source cannot verify a receipt. Also state their onboarding cost and whether they add source-specific logic to every surface.
- Integrate a design decision into the section it belongs to. Do not append dated "owner aligned" / "supplement" notes; state the current model once.

## PRs and issues

- Start with a focused issue for new features or any source-writeback change.
- Use the issue forms for reproducible bug reports and scoped feature proposals; English and Chinese submissions are welcome.
- Use the dedicated forms for [macOS first-run feedback](https://github.com/JankinLee/hozo/issues/new?template=macos_first_run.yml) and [source adapter or integration proposals](https://github.com/JankinLee/hozo/issues/new?template=source_adapter_proposal.yml). They are voluntary public reports (no telemetry); redact keys, tokens, personal paths, ledgers, and session content.
- Keep unrelated refactors separate from behavior changes.
- Use clear commits; DCO sign-off (`git commit -s`) is welcome unless the repository later adopts a different policy.
- Security reports: do not open a public issue; follow `SECURITY.md`.

## Good places to help

- source adapters, UI i18n/a11y, observability reports, packaging/CI, docs for newcomers, tests for recovery/idempotency.
- Real macOS first-run reports (v1.1.0 CLI/Web preview or the unreleased Electron alpha built from main), and external source adapters/companion bridges that declare capabilities and receipt limits honestly through the proposal form.
- Large structural moves under `src/attention` should start with an architecture discussion (see `docs/ARCHITECTURE.md`). Every meaningful change should pass the Attention-value lens in `docs/QUALITY-GATES.md`.
- Automated agents should also read the repository [AGENTS.md](AGENTS.md).
