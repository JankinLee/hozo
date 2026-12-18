# AGENTS.md

Hozo is a local-first attention manager. This file is the short entry point for coding agents and contributors working in this repository.

## Read first

- [docs/ALIGNMENT.md](docs/ALIGNMENT.md) — one-page shared understanding and common misreadings
- [docs/ATTENTION-CHARTER.md](docs/ATTENTION-CHARTER.md) — full product model: value, boundaries, allocation, autonomy
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — code map, data flow, source writeback and receipts
- [docs/QUALITY-GATES.md](docs/QUALITY-GATES.md) — review lenses and verification requirements

## Core objective

**The external world submits attention requests; Hozo maximizes the value of human attention under the user's attention budget.**

- Requests are candidates, not the objective. Do not optimize request satisfaction, request throughput, or response speed as ends in themselves.
- Hozo includes coding-agent approvals, clarification questions and blocked sessions as first-class AttentionRequests. They still go through Frame, attention windows, budgets, urgency and the user's control.
- A_attn (Judge + Prepare + allocation) is the value-judgment layer. Deterministic state machines cover execution, idempotency and receipts; they do not replace A_attn.
- Without a usable real Judge and Prepare, there is no A_attn capability and no deterministic window / priority / merge / escape routing: requests are presented as accept / now / surfaced.
- `never` is a hard boundary. The urgent override is an allocation result that can cross a normal window, not a bypass around Hozo. The user always has the Now right (Pull now / resurface).
- Source writeback is explicit, receipt-backed and fail-closed. Never claim success without a source receipt.
- Source-side ask skills are indirect source shaping, not a protocol. Put shared behavior behind one canonical contract rather than duplicating source specifics in each surface.

## Documentation and review rules

- Integrate a decision into the section it belongs to. Do not append dated "owner aligned / supplement / note" blocks or chronological patch logs to docs; state the current model once, in the right place.
- Use ALIGNMENT.md for the short reading; use ATTENTION-CHARTER.md for the "why"; use ARCHITECTURE.md and USER-GUIDE.md for current implementation details.
- Before proposing behavior, answer the review questions in ALIGNMENT.md. Every meaningful change should pass the Attention-value lens in QUALITY-GATES.md.
- Prefer a small, testable change. Respect [CONTRIBUTING.md](CONTRIBUTING.md) and the scope rules.
