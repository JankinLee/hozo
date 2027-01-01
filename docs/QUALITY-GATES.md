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
- If FALSIFIED, fix and re-review with a new reviewer; do not weaken the acceptance claim to dodge a finding. If **five** fresh-context rounds on the same milestone are still FALSIFIED, stop patching the same design: re-check the problem framing, assumptions and verification method; consider redesign, a smaller scope, or a different validation approach, and record why the path is continued or replaced. Do not burn attention on a sixth patch loop without this reassessment.
- For real source actions, also apply an anti-evasion check: never replace a missing capability with a fake button, hide the missing authority, or narrow the capability set without an explicit owner decision.
- **M10 decision sufficiency**: do not push reviewer findings or routine lifecycle decisions to the owner. A FALSIFIED finding is fixed and re-reviewed by the implementer. When evidence is sufficient, decide and act; when facts are missing but obtainable, probe first. Only a genuine remaining value/boundary/authority trade-off goes to the owner, with options + impact + recommendation + evidence. Policy lifecycle maintenance (retire declarations with no runtime consumer, due review with hit evidence, stale Frame-confirmation cleanup) is A_attn autonomous maintenance, not an owner decision; changing disposition semantics, boundaries or permissions remains owner-confirmed.

## Full regression / reassessment gate

A gate has two jobs: establish what regressed, and re-evaluate whether the current plan, assumptions, active gates and earlier verdicts still hold. A green test run is not, by itself, a gate pass.

Run this gate:

- at each major Goal checkpoint and before any Goal delivery;
- for broad or cross-cutting changes (Frame/Goal changes, permissions, source writeback, quality-gate changes), or when targeted evidence cannot cover the risk;
- whenever new friction, a failed gate, a user-reported bug or an uncorroborated source receipt contradicts a prior **VERIFIED** verdict or assumption.

Requirements:

1. **Full sequential regression** — run `pnpm test:suite` sequentially plus typecheck, and record the actual passed, failed and skipped counts. Run the real DOM/source/Mac/CUA checks required by the claim. A silent skip or an unexplained skip is a gate failure; a real environment that cannot be exercised is recorded as unobserved for that claim, never as pass.
2. **Reassessment** — use the latest friction, failures, receipts and real-use evidence to re-check the Goal, assumptions, active gates and earlier VERIFIED verdicts. Decide which gates to keep, add, strengthen, relax or retire. A prior VERIFIED verdict stays scoped to its evidence and must be rechecked when conditions change.
3. **Own the gaps** — every new failure or friction gets an owning regression test or fixed probe, and a gate decision, before the next gate. A known unresolved gap must not be hidden as "out of scope" or "backlog": it needs an explicit blocking reason, an owner and a next re-check point.
4. **Pass condition** — full regression has no unexplained failure or skip, the reassessment is recorded, and there is no unowned gap from the new evidence. If it does not pass, do not deliver the Goal; fix, reassess or narrow the claim.

Small slices still use typecheck + affected tests + necessary targeted regression. Do not run the full suite after every small fix or review-fix iteration.

## Friction-driven incremental gates

- **Friction enters the record.** Every user-reported bug, failed fresh-context verdict, repeated source fallback, uncorroborated receipt or real-use surprise becomes a gate input before the next gate. It is not parked in a separate list.
- **Make it reproducible first.** Turn the friction into a failing case that a test or fixed probe can reproduce, including a positive or negative control where applicable. "Be more careful" is not a gate update.
- **Change the gate only with evidence.** Check which existing lens or gate should have caught it. Add or strengthen a gate when the failure proves a missing check; merge or retire redundant gates with a recorded reason. Gate growth is incremental, bounded and reviewed at the full regression/reassessment gate — not a wish list.
- **Pay the attention cost.** State the added time/tokens/review load and make sure the gate does not displace higher-value work. A repeated same-failure patch loop still has the five-round limit in the fresh-context gate; more gates do not replace redesign when the assumptions are wrong.
- **Close the loop.** Every gate change names the friction that triggered it, the regression/probe that closes it, its owner and where it will be re-evaluated.

## Rules of thumb

- Source action success requires a **source receipt** (DSH completed turn / validated Claude result). `accepted` / HTTP 200 / local `acted` is not the same as success.
- A missing model configuration must not silently fall back to deterministic classification; A_attn autonomy is off without usable Judge + Prepare. Source events are held/unprocessed (no allocation or attention surface), blocking source decisions stay with the source UI, and held items are evaluated before any explicit release.
- Do not expose secrets, local paths, private ledger data or screenshots with real content.
- A request being blocked, urgent, or from a coding agent is an input to allocation — not a licence to interrupt. "Show the raw question immediately" is only an urgent/accept-now delivery behaviour.
- Skills and source-side ask conventions shape requests indirectly; they are not an enforceable protocol. A protocol is not N+M until sources actually adopt its contract.
- Prefer small verifiable steps with tests; use temp data dirs rather than real user data for tests.


## When to run

- **Every change**: typecheck, affected tests, and the necessary targeted regression. Do **not** run the full sequential suite after every small slice or review-fix iteration. Run the **Full regression / reassessment gate** above at major Goal checkpoints/delivery, for a broad/critical change, or when new friction invalidates prior evidence; CI still runs the dependency audit. Balance quality with cost and attention.
- **Meaningful or high-risk change, or a milestone**: one independent fresh-context reviewer using the relevant lenses above. Small local iterations do not each need a new reviewer.
- **Formal recorded gate (optional)**: when a durable, fingerprint-bound verdict is needed, use the [acceptance-gate helper](../scripts/acceptance-gate.mjs) (`pnpm acceptance:manifest`, `acceptance:record`, `acceptance:check`). It checks manifests, content fingerprints, two distinct reviewer records (`batch` and `delivery`) and transcript shape; it does not spawn reviewers or prove independence by itself.
- **Goal delivery — CUA product acceptance**: before declaring a Goal delivered, use the computer-use (CUA) capability to exercise the real running Hozo product and record the user-visible flows, observations/screenshots, results and failures. This is separate from API/DOM tests and fresh-context review; it cannot be replaced by them. A failed or missing CUA acceptance blocks Goal delivery. Use backups or an isolated environment for destructive checks, and never fabricate the acceptance record.
- Recorded `VERIFIED` transcripts include `VERDICT:`, `EVIDENCE:`, `FINDINGS:`, `POSITIVE_CONTROL:` and an `M10_AUDIT: none` line. `M10_AUDIT` is the anti-evasion check line described above; write `none` only when that check found no evasion.

This file is the single active review protocol for this repository. Historical acceptance ledgers and maintainer notes are archived outside the public snapshot and are not required to use these gates.

These gates come from repeated real-use failures and are intended as a working standard, not a bureaucratic checkbox. Exact acceptance dossiers from the maintainer's local work are intentionally not part of this snapshot.
