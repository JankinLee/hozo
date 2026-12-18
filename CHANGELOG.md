# Changelog

## 0.1.0-public-preview — 2026-12-18

First public snapshot of Hozo (code version 1.1.0).

### Includes

- Local-first Frame → judge/prepare → allocation → surface pipeline with append-only ledger.
- DSH and Claude Code CLI source integrations, including explicit user-triggered replies with source receipts.
- Approval/question/PermissionRequest decision paths with failure and timeout semantics.
- Configurable Judge + Prepare model readiness gate; no A_attn autonomy without both real stages.
- Autonomy 0–3 with empty default action grants, capability-scoped calibration holds and local memory/proposals.
- Today / Outside / Observability / Settings desktop UI, readiness onboarding and EN/ZH localization for the main flows.
- Windows x64 portable and NSIS packaging with keep/delete history choice on uninstall.
- AgentOS read-only handoff; Codex read-only transcripts; generic JSON/JSONL inputs.

### Known limits at this snapshot

- Windows-first early preview, not production-hardened; loopback/local-trust security model.
- No unified source adapter protocol or plugin marketplace.
- Attention source layout still needs a responsibility-based split.
- Some older design/decision notes are archived outside the public repository.
