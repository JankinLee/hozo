# Contributing to Hozo

Thanks for helping. Hozo is an early-stage, local-first attention manager. Please keep changes small, testable, and explicit about permissions and receipts.

## Setup

- Windows 10/11 (primary), Node.js 22 LTS (recommended), pnpm 12
- `pnpm install`
- Copy `.env.example` to `.env` only if you need a real model key locally. Never commit `.env`, `hozo.config.json`, `attention/` user data or screenshots with real input.

## Checks before a PR

1. `pnpm exec tsc --noEmit -p tsconfig.json`
2. Sequential full tests (Windows): `pnpm test:suite`
3. If you touched UI or user-visible copy, run the relevant `ui.spec.ts` real Chrome checks and include zh/en impact.
4. Do not include real credentials, personal paths, private ledgers or session transcripts.

## Scope and design rules

- Hozo manages human attention; it is not an agent runtime or model router. Keep external agents out of Hozo's core.
- Respect the user's Frame: never auto-change frame semantics, never hide missing authority, never claim a source action succeeded without a receipt.
- Real source writeback (DSH / Claude) requires an explicit user action; do not expose automatic send through autonomy or actionGrants.
- New source adapters should declare capabilities honestly (observe / approval / question / reply) and fail closed when the source cannot verify a receipt.

## PRs and issues

- Start with a focused issue for new features or any source-writeback change.
- Use the issue forms for reproducible bug reports and scoped feature proposals; English and Chinese submissions are welcome.
- Keep unrelated refactors separate from behavior changes.
- Use clear commits; DCO sign-off (`git commit -s`) is welcome unless the repository later adopts a different policy.
- Security reports: do not open a public issue; follow `SECURITY.md`.

## Good places to help

- source adapters, UI i18n/a11y, observability reports, packaging/CI, docs for newcomers, tests for recovery/idempotency.
- Large structural moves under `src/attention` should start with an architecture discussion (see `docs/ARCHITECTURE.md`).
