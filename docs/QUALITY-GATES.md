# Quality gates for contributors

Hozo is an attention manager and sometimes sends real replies to agents. A plausible-looking demo is not enough. Changes that touch routing, permissions, source replies or user-facing state need evidence. Read [ALIGNMENT.md](ALIGNMENT.md) first; the objective is the value of human attention under the user's attention budget, not request throughput.

## Seven-lens review

For meaningful changes, review with these lenses:

1. **Attention value** — does this change improve the value of the user's limited attention (better decisions, less cost, lower re-entry), or merely move/accelerate requests? Name the **allocation / transformation / optimization** dimension and its expected effect on `v` and `c`. Do not treat "faster", "more responses", or "more requests handled" as the goal. Keep the window / urgent / never boundary intact, keep A_attn as the judgment layer rather than replacing it with deterministic routing, and state any new user or source onboarding cost. Source-specific logic in a surface is a warning sign of N×M; put it behind a canonical contract instead.
2. **Quality / correctness** — invariants, edge cases, invariants around missing data, deterministic boundaries.
3. **Performance** — polling cost, repeated DOM rebuilds, unnecessary model calls.
4. **Cost** — LLM judge/prepare calls and token/cost impact; do not hide an unbounded call behind an innocent UI change.
5. **Security & permissions** — local tokens, loopback binding, capability/authority checks, no privilege escalation from text or state.
6. **Error recovery** — crash/retry/timeout/partial failure; never claim success without a source receipt; preserve idempotency.
7. **Observability** — can the user/operator see why a request was routed, which model was used, what failed, what was sent?

Add the **real-use lens**:

- **First-run defaults**: actually run bootstrap with a fresh temp data dir and fresh config, not only tests that hand-build a Frame.
- **Real ledger replay**: replay realistic inputs, including noise, bursts and user actions, not only tiny hand-written fixtures.
- **Visible truthfulness**: what the UI says about authority, readiness, result, and CTA must match the actual state. Never show "ready" when unconfigured or "sent" without a receipt.
- **Perception**: idle polling must not rebuild the page or lose input; language switch must not leave mixed-language UI; hierarchy must lead with the conclusion.
- **Unobserved is not pass**: an unverified live path must be recorded as unobserved, not implied by unit tests.
- **Friction becomes a regression**: every user-reported bug becomes a test or a fixed probe before the next gate.

## Fresh-context gate

- A fresh reviewer (a separate context that did not implement the change) reviews the artifact.
- The reviewer returns only **VERIFIED** or **FALSIFIED** plus evidence and checks a **positive control** (a known-bad input must fail the check).
- If FALSIFIED, fix and re-review with a new reviewer; do not weaken the acceptance claim to dodge a finding.
- For real source actions, also apply an anti-evasion check: never replace a missing capability with a fake button, hide the missing authority, or narrow the capability set without an explicit owner decision.

## Rules of thumb

- Source action success requires a **source receipt** (DSH completed turn / validated Claude result). `accepted` / HTTP 200 / local `acted` is not the same as success.
- A missing model configuration must not silently fall back to deterministic classification; A_attn autonomy is off without usable Judge + Prepare.
- Do not expose secrets, local paths, private ledger data or screenshots with real content.
- A request being blocked, urgent, or from a coding agent is an input to allocation — not a licence to interrupt. "Show the raw question immediately" is only an urgent/accept-now delivery behaviour.
- Skills and source-side ask conventions shape requests indirectly; they are not an enforceable protocol. A protocol is not N+M until sources actually adopt its contract.
- Prefer small verifiable steps with tests; use temp data dirs rather than real user data for tests.

These gates come from repeated real-use failures and are intended as a working standard, not a bureaucratic checkbox. Exact acceptance dossiers from the maintainer's local work are intentionally not part of this snapshot.
