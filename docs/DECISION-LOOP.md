# The attention loop: Source → Hozo → you → Source

Hozo is the user's **attention entry** for agents and tools. Requests enter Hozo from a source; A_hozo (Judge + Prepare + allocation) decides whether the request deserves the user's attention under the user's Frame, windows, budget and autonomy. If it does, Hozo prepares the decision and returns the user's explicit choice to the source through a real channel. If it does not, Hozo keeps the user's attention free and handles the request under the Frame instead of interrupting them.

**A local-only acknowledgment is not a decision return.** The value of the loop is not a notification or a local “Acknowledge” record; it is the complete path from a source asking the user something, to an explicit user choice, back to the source that needs it.

![The Hozo attention loop](assets/attention-loop.svg)


## The loop in five steps

1. **Source → Hozo.** An agent, tool or source submits an `AttentionRequest` with its summary, evidence, and (when it has them) structured options. Native sources use their own hooks/protocols; generic JSON/JSONL sources can use Source Bridge.
2. **Hozo judges and allocates.** Judge/Prepare and allocation decide the request's class, priority, form and timing from the Frame and budget. Decision requests also get a decision-sufficiency (M10) assessment. When Judge/Prepare or the Frame is not ready, non-blocking events are held rather than turned into invented attention cards; blocking native requests stay in the source's native UI.
3. **Worth your attention?** If A_hozo decides the decision is not worth your attention, the request is absorbed, deferred, returned or otherwise handled under your Frame and bounded authority — it does not interrupt you. This is not the same as Hozo silently executing arbitrary agent work: executing/side-effecting capabilities keep their own grants and receipts.
4. **You participate when it is worth it.** Hozo presents the prepared context, options, impacts, risks and a recommendation. The choice is yours: selecting a path is not the same as endorsing a recommendation, and “Acknowledge locally” never implies a choice.
5. **Hozo → Source.** The explicit choice is returned through the source's return channel and recorded with honest receipt status. Native approvals/questions/replies use their source protocols; generic reply-capable sources receive a local answer record that the requesting bridge can read. A submitted/unconfirmed return is never presented as a confirmed source receipt or as completed work.

## Choices that can return

Two kinds of decision choices are supported for reply-capable generic sources:

- **Source-provided `options`** — the source knows what each option means. These take precedence.
- **A_hozo M10 paths** — when the source supplied no options and the latest Judge marked the request `value_tradeoff` with at least two paths, Hozo's own paths become selectable on due cards. The answer records `optionSource: "hozo.m10"`, its `label`, `description` (the path impact) and `recommended` (a recommendation only; never an automatic decision).

Source options win over Hozo-generated paths. Hozo-generated path ids are content-addressed: if a later Judge replaces the paths, a fresh click on an old id fails closed; retries of an already-recorded answer still succeed. Choices are shown only on due cards for sources that have a configured return channel. A request with choices is not merged with another request, so each answer remains addressable.

## Return channels today

| Source | User participation | Return channel | Receipt / limit |
|---|---|---|---|
| Claude Code | PermissionRequest / AskUserQuestion / Stop-family cards | Native hook responses; guarded CLI reply for Stop-family cards | Source-confirmed only where the matching evidence exists; question adoption and reply delivery remain unconfirmed; details in [USER-GUIDE](USER-GUIDE.md) and [ARCHITECTURE](ARCHITECTURE.md) |
| DSH | Approvals / questions / turn-end replies | Opt-in DSH host plugin (`sessionController.prompt` for replies) | Durable source ack / turn outcome; not proof the work is complete |
| Codex | Attach-only approvals, structured questions, transcript turn-end replies | Shared app-server JSON-RPC; `turn/start` only for an idle existing thread | Partial; question adoption unconfirmed; reply and approval outcomes are only what the correlated host events prove |
| Generic JSONL / Source Bridge | Due cards with source options or A_hozo M10 paths | Local append-only reply file (`reply.path`); Source Bridge MCP `hozo_wait_for_decision` / CLI `wait` | `bridge.choice` is `submitted`: written locally, requester unconfirmed. No agent ack or native source receipt yet. |
| AgentOS | Read-only handoff | None (no public writeback API) | Hozo shows a handoff note, never fake buttons |
| Read-only transcripts / custom read-only sources | Local decision support only unless they also have a reply channel | None | Not a completed return; Hozo does not fabricate a writeback |

The [Source Bridge README](../integrations/hozo-source-bridge/README.md) documents the generic protocol, its local-file semantics and the current limits.

## Known gaps (same class, tracked honestly)

- **Native sources do not yet receive Hozo-generated choices generally.** Claude Code, DSH and Codex can return answers to source-native prompts, and some cards have free-text replies, but A_hozo-generated M10 paths are currently selectable only on reply-capable generic sources. A native Hozo decision-return contract is still open.
- **No explicit outcome for “Hozo did not involve the user”.** When Hozo absorbs, defers or ignores a request from an agent waiting on an answer, the generic Source Bridge currently sees no answer until timeout. `hozo_wait_for_decision` timeout means “no answer yet”, not rejection or an autonomous result. An explicit no-attention/deferred outcome for waiting agents is not implemented.
- **No requester acknowledgement for generic returns.** The local reply file records the Owner's choice, but the requesting agent does not acknowledge reading it. `submitted` therefore never becomes a source receipt; this is deliberate and must not be papered over.
- **Decision-chain lineage and freshness are not implemented.** A later status report about an existing decision can arrive as a new request from another source (for example a DSH `turn_end` while the original agent decision is still pending). Hozo's merge logic is limited to same-source exact-summary/session bursts; it has no cross-source decision key, follow-up/supersede relationship, or automatic prepared refresh when a related card or channel changes. A follow-up can therefore appear as a second “needs you” card with stale wording, or show inert option text when its source has no structured return channel. Planned: optional `relatedTo`/`decisionKey` hints, A_hozo relation judgment, chain-level display and counting, invalidation/re-prepare on related changes, and no pseudo-actionable choices for channel-less sources.
- **Sources with no return channel remain local-only.** AgentOS and read-only feeds cannot receive a user decision. Hozo records/display their state honestly rather than offering action buttons that cannot complete the loop.
- **The generic reply file is a local outbox, not a hardened channel.** It is filesystem-protected only, single-user, and not authenticated; treat it as sensitive local data. Source Bridge npm publication and third-party MCP-host validation are still pending.
- **Recommendation is not decision.** A_hozo recommends a path when it can, but value trade-offs remain the user's choice; Hozo never turns a recommendation into an automatic return.

## Design rules that follow from this

- Every source integration should declare whether it has a real return channel and which evidence it provides. The capability matrix and receipts remain the source of truth.
- A user-facing choice is complete only when an explicit choice can be returned to the source it belongs to. The UI must not present a local-only action as if it answered the source.
- “Worth the user's attention” and “what the source still needs to know” are separate gates: A_hozo decides the first; the source-action protocol and receipt rules decide the second.
- Timeout, cancellation, inability to return and unconfirmed delivery are visible outcomes, never success.

## Related

- [Alignment brief](ALIGNMENT.md) · [Attention Charter](ATTENTION-CHARTER.md) · [Architecture](ARCHITECTURE.md) · [User guide](USER-GUIDE.md)
- [Source Bridge / MCP](../integrations/hozo-source-bridge/README.md) · [Magpie gateway guide](MAGPIE-GATEWAY.md) · [Real demo](demo/README.md)
- [中文版](DECISION-LOOP.zh-CN.md)
