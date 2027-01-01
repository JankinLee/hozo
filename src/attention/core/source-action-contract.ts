/**
 * G1 shared source-action contract — one descriptive, read-only table for the three built-in
 * sources' write paths (approval / question / reply).
 *
 * This is NOT a permission, routing, Judge, Prepare or autonomy input. Nothing here authorizes an
 * action or mints a grant: runtime handlers keep their own state machines and receipt evidence.
 * The table only records the facts that used to be duplicated across adapters/UI/tests:
 *   - identity: is the request id source-stable, per-delivery, adapter-local or Hozo-minted?
 *   - idempotency: the ledger idempotencyKey is an audit-correlation label, not a dedupe constraint;
 *     real dedupe comes from request.id + in-memory broker/runner + source evidence/ack.
 *   - nativeFallback: what happens on timeout/failure (no invented decision, native source flow kept).
 *   - receipt: what the recorded evidence actually proves (never delivery or verification).
 *   - authority: every action is an explicit user decision; only the two existing approval channels
 *     (DSH approval, Claude PermissionRequest) may use bounded-act actionGrants or a 24h quick grant.
 *
 * Consumers of this module: the bounded-act capability whitelist (`core/bounded-act.ts`), the
 * quick-grant API whitelist (`transport/ui.ts`) and the shared resolution idempotency-key helper
 * used when appending `resolution` ledger records. Tests pin the facts below.
 */

export const SOURCE_ACTION_CAPABILITIES = [
  'dsh.approval',
  'dsh.question',
  'dsh.reply',
  'claude.permission',
  'claude.question',
  'claude.reply',
  'codex.approval',
  'codex.question',
  'codex.reply',
] as const;
export type SourceActionCapability = (typeof SOURCE_ACTION_CAPABILITIES)[number];

export type SourceActionIdentityKind = 'source-stable' | 'per-delivery' | 'adapter-local' | 'hozo-minted';
export type SourceActionEvidenceKind =
  | 'source-ack'
  | 'hook-response'
  | 'tool-executed'
  | 'item-outcome'
  | 'request-resolved'
  | 'turn-end'
  | 'validated-run'
  | 'turn-outcome';

export interface SourceActionIdentitySpec {
  readonly kind: SourceActionIdentityKind;
  /** How the AttentionRequest / reply identity is formed (current implementation fact). */
  readonly basis: string;
}

export interface SourceActionIdempotencySpec {
  /** Always `audit-correlation`: the key is an audit label, never a uniqueness constraint. */
  readonly keyRole: 'audit-correlation';
  /** Key format produced by `resolutionIdempotencyKey`: `<requestId>:<tag>:<attempt>`. */
  readonly keyShape: string;
  /** What actually prevents duplicate handling / duplicate sends. */
  readonly transportDedupe: string;
  /** Retry rule owned by the action's state machine. */
  readonly retryPolicy: string;
}

export interface SourceActionFallbackSpec {
  /** Native/host behavior when Hozo reaches no decision or loses certainty. */
  readonly onTimeoutOrFailure: string;
}

export interface SourceActionReceiptSpec {
  readonly evidenceKind: SourceActionEvidenceKind;
  /** What the best recorded evidence proves. */
  readonly proves: string;
  /** What it never proves. */
  readonly doesNotProve: string;
}

export interface SourceActionAuthoritySpec {
  readonly userDecision: 'required';
  /** May a Frame actionGrant drive bounded_act at autonomy level 3? */
  readonly boundedActAllowed: boolean;
  /** May the explicit one-click 24h quick-grant control be shown/minted? */
  readonly quickGrantAllowed: boolean;
  /** Hozo never approves/answers/replies automatically. */
  readonly automaticAllowed: false;
}

export interface SourceActionContract {
  readonly capability: SourceActionCapability;
  readonly source: 'dsh' | 'claude' | 'codex';
  readonly action: 'approval' | 'question' | 'reply';
  readonly identity: SourceActionIdentitySpec;
  readonly idempotency: SourceActionIdempotencySpec;
  readonly nativeFallback: SourceActionFallbackSpec;
  readonly receipt: SourceActionReceiptSpec;
  readonly authority: SourceActionAuthoritySpec;
}

const NO_DELIVERY = 'delivery, completion or verification of the work';
const AUDIT_KEY = '`<requestId>:<tag>:<attempt>`; attempt is currently always 1 and the ledger has no uniqueness constraint';

const RAW_CONTRACTS: readonly SourceActionContract[] = [
  {
    capability: 'dsh.approval',
    source: 'dsh', action: 'approval',
    identity: { kind: 'per-delivery', basis: '`dsh:approval:<approvalId>` from the DSH plugin per approval request (not a source-stable id).' },
    idempotency: {
      keyRole: 'audit-correlation', keyShape: AUDIT_KEY,
      transportDedupe: 'request.id ledger dedupe + in-memory approval broker pending entry; source answer is the plugin ack, idempotent on resolutionId+outcome and retried by the plugin up to 3 attempts (250ms linear backoff, 5s timeout each); Hozo keeps a 30s ack window.',
      retryPolicy: 'one explicit user decision; ack retries are transport-only and never retry the decision; timeout returns to the native flow; no automatic answer.',
    },
    nativeFallback: { onTimeoutOrFailure: 'Timeout/no decision → Hozo answers handled:false and records returned_to_source; a claimed request that cannot settle may answer handled:true + outcome unavailable (DSH host native fallback for that path is unverified: dsh-unavailable-fallback-unverified). No invented decision.' },
    receipt: { evidenceKind: 'source-ack', proves: 'the DSH plugin accepted the answer response', doesNotProve: NO_DELIVERY + '; an ack is not an execution result.' },
    authority: { userDecision: 'required', boundedActAllowed: true, quickGrantAllowed: true, automaticAllowed: false },
  },
  {
    capability: 'dsh.question',
    source: 'dsh', action: 'question',
    identity: { kind: 'per-delivery', basis: '`dsh:question:<questionRequestId>` from the DSH plugin per question request.' },
    idempotency: {
      keyRole: 'audit-correlation', keyShape: AUDIT_KEY,
      transportDedupe: 'request.id ledger dedupe + in-memory question broker; source answer is the plugin ack, idempotent on resolutionId+outcome and retried by the plugin up to 2 attempts (200ms backoff, 5s timeout each); Hozo keeps a 30s ack window.',
      retryPolicy: 'one explicit user answer; ack retries are transport-only; no automatic answer; plan-review questions stay in the native flow.',
    },
    nativeFallback: { onTimeoutOrFailure: 'Timeout/no decision → Hozo answers handled:false and records returned_to_source; the native DSH flow keeps plan-review questions (never claimed); a claimed request that cannot settle may answer handled:true + outcome unavailable (host fallback unverified: dsh-unavailable-fallback-unverified). No invented decision.' },
    receipt: { evidenceKind: 'source-ack', proves: 'the DSH plugin accepted the answer response', doesNotProve: NO_DELIVERY + '; the ack does not prove the answer was used.' },
    authority: { userDecision: 'required', boundedActAllowed: false, quickGrantAllowed: false, automaticAllowed: false },
  },
  {
    capability: 'dsh.reply',
    source: 'dsh', action: 'reply',
    identity: { kind: 'hozo-minted', basis: 'Hozo replyId, sent to DSH as the session/prompt requestId; the plugin is idempotent on that requestId.' },
    idempotency: {
      keyRole: 'audit-correlation', keyShape: AUDIT_KEY,
      transportDedupe: 'replyId bound to immutable item/session/text; plugin redelivers the same requestId; each message gets one new replyId.',
      retryPolicy: 'explicit user retry reuses the same replyId only for timeout/failed-before-completion; no automatic resend; one reply per turn-end item.',
    },
    nativeFallback: { onTimeoutOrFailure: 'The reply stays failed/timeout until an explicit user retry with the same replyId; no decision is invented and no second message is queued.' },
    receipt: { evidenceKind: 'turn-end', proves: 'a turn-end correlated with the reply reported completed', doesNotProve: NO_DELIVERY + '; accepted only means DSH admitted the prompt.' },
    authority: { userDecision: 'required', boundedActAllowed: false, quickGrantAllowed: false, automaticAllowed: false },
  },
  {
    capability: 'claude.permission',
    source: 'claude', action: 'approval',
    identity: { kind: 'per-delivery', basis: '`claude-hook:<session>:<event>:<hash>:<uuid>` — PermissionRequest adds a random suffix per delivery; there is no source-stable PermissionRequest id.' },
    idempotency: {
      keyRole: 'audit-correlation', keyShape: AUDIT_KEY,
      transportDedupe: 'request.id ledger dedupe + in-memory HTTP hook wait; the hook response written once is the only delivery attempt.',
      retryPolicy: 'one explicit user decision; on timeout/cancel/abort Hozo returns no decision ({}) and Claude keeps its native permission UI.',
    },
    nativeFallback: { onTimeoutOrFailure: 'No hook decision is returned (empty {}); Claude keeps its native permission UI; Hozo never returns allow without an explicit decision.' },
    receipt: { evidenceKind: 'hook-response', proves: 'Hozo wrote the hook decision (allow/deny) to Claude', doesNotProve: 'source acknowledgement, execution or ' + NO_DELIVERY + '; a hook response is not an independent ack.' },
    authority: { userDecision: 'required', boundedActAllowed: true, quickGrantAllowed: true, automaticAllowed: false },
  },
  {
    capability: 'claude.question',
    source: 'claude', action: 'question',
    identity: { kind: 'source-stable', basis: '`claude-question:<session_id>:<tool_use_id>` — source-stable per AskUserQuestion tool use.' },
    idempotency: {
      keyRole: 'audit-correlation', keyShape: AUDIT_KEY,
      transportDedupe: 'request.id is source-stable; the broker keeps one pending entry per id; PostToolUse must match the same session+tool_use_id and the exact answers returned.',
      retryPolicy: 'one explicit user answer from the PreToolUse wait; duplicate delivery while pending is not re-claimed; no automatic answer.',
    },
    nativeFallback: { onTimeoutOrFailure: 'Hozo returns no hook decision ({}) so Claude keeps its native permission/question flow; on timeout/cancel/abort the answer map is not applied.' },
    receipt: { evidenceKind: 'tool-executed', proves: 'a same-process PostToolUse in the 5-minute evidence window executed the tool with exactly the answers Hozo returned', doesNotProve: 'an explicit approval ack, model adoption of the answers, or ' + NO_DELIVERY + '.' },
    authority: { userDecision: 'required', boundedActAllowed: false, quickGrantAllowed: false, automaticAllowed: false },
  },
  {
    capability: 'claude.reply',
    source: 'claude', action: 'reply',
    identity: { kind: 'hozo-minted', basis: 'Hozo replyId kept internally and never sent to Claude; Claude has no upstream idempotency key.' },
    idempotency: {
      keyRole: 'audit-correlation', keyShape: AUDIT_KEY,
      transportDedupe: 'one active reply per session/item in the ledger; the resumed CLI session_id must match the card session.',
      retryPolicy: 'only pre-send failures are retryable; timeouts, EOF, invalid result or restart become unconfirmed and are never auto-retried or resent via replyId.',
    },
    nativeFallback: { onTimeoutOrFailure: 'Unconfirmed (never succeeded); no second CLI run is started automatically or by replaying the replyId.' },
    receipt: { evidenceKind: 'validated-run', proves: 'the resumed Claude CLI run ended with matching session_id, validated result and exit code', doesNotProve: NO_DELIVERY + '.' },
    authority: { userDecision: 'required', boundedActAllowed: false, quickGrantAllowed: false, automaticAllowed: false },
  },
  {
    capability: 'codex.approval',
    source: 'codex', action: 'approval',
    identity: { kind: 'adapter-local', basis: '`codex:approval:<sha256(businessKey)[:32]>` built by the Hozo adapter; the adapter approvalId is not source-stable across retries.' },
    idempotency: {
      keyRole: 'audit-correlation', keyShape: AUDIT_KEY,
      transportDedupe: 'request.id ledger dedupe + in-memory broker pending entry; one JSON-RPC response per request; first responding client wins on the shared app-server.',
      retryPolicy: 'one explicit user allow-once/reject; no automatic answer; serverRequest/resolved alone is not success.',
    },
    nativeFallback: { onTimeoutOrFailure: 'On Hozo TTL/connection loss/restart the card ends as timeout + codex-outcome-unconfirmed; Hozo sends no accept/decline and the native TUI or another client may still answer.' },
    receipt: { evidenceKind: 'item-outcome', proves: 'a matching item/completed for the same thread/turn/item reported the source outcome (completed/declined/failed)', doesNotProve: NO_DELIVERY + '.' },
    authority: { userDecision: 'required', boundedActAllowed: false, quickGrantAllowed: false, automaticAllowed: false },
  },
  {
    capability: 'codex.question',
    source: 'codex', action: 'question',
    identity: { kind: 'adapter-local', basis: '`codex:question:<sha256(businessKey)[:32]>` built by the Hozo adapter from the request business key.' },
    idempotency: {
      keyRole: 'audit-correlation', keyShape: AUDIT_KEY,
      transportDedupe: 'request.id ledger dedupe + in-memory broker pending entry; one JSON-RPC response per request; first responding client wins.',
      retryPolicy: 'one explicit user answer; no automatic answer; submitted answers never become succeeded (no item.completed; only unconfirmed).',
    },
    nativeFallback: { onTimeoutOrFailure: 'On resolved/turn end/disconnect/restart/TTL a submitted answer becomes timeout + codex-answer-unconfirmed; Hozo never sends a fallback answer and the native flow may keep the request.' },
    receipt: { evidenceKind: 'request-resolved', proves: 'the server request resolved; Hozo submitted its answer before that', doesNotProve: 'model adoption of the answers, execution, or ' + NO_DELIVERY + '.' },
    authority: { userDecision: 'required', boundedActAllowed: false, quickGrantAllowed: false, automaticAllowed: false },
  },
  {
    capability: 'codex.reply',
    source: 'codex', action: 'reply',
    identity: { kind: 'hozo-minted', basis: 'Hozo replyId + the real turn/start turnId (correlated with threadId); clientUserMessageId is not used as an idempotency key.' },
    idempotency: {
      keyRole: 'audit-correlation', keyShape: AUDIT_KEY,
      transportDedupe: 'one reply per item and one active reply per thread; same text while active/succeeded is an idempotent replay; knownTurnIds snapshot rejects a merged pre-existing turn.',
      retryPolicy: 'only failures proven before any turn started are retryable with the same replyId+text; unconfirmed is never auto-retried or resent via replyId.',
    },
    nativeFallback: { onTimeoutOrFailure: 'Unconfirmed, never succeeded; no automatic resend; the user must check Codex before sending anything again.' },
    receipt: { evidenceKind: 'turn-outcome', proves: 'a turn/completed exactly matching threadId+turnId reported the turn ended (completed/failed/interrupted)', doesNotProve: NO_DELIVERY + '; succeeded only means the turn ended.' },
    authority: { userDecision: 'required', boundedActAllowed: false, quickGrantAllowed: false, automaticAllowed: false },
  },
];

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

/** Stable table ordered as SOURCE_ACTION_CAPABILITIES (dsh → claude → codex). Deeply frozen. */
export const SOURCE_ACTION_CONTRACTS: readonly SourceActionContract[] = deepFreeze(RAW_CONTRACTS);

export function sourceActionContract(capability: string): SourceActionContract | undefined {
  return SOURCE_ACTION_CONTRACTS.find(entry => entry.capability === capability);
}

/** Capabilities with a production bounded-act/quick-grant consumer: DSH approval and Claude PermissionRequest only. */
export const BOUNDED_ACT_CAPABILITIES = ['dsh.approval', 'claude.permission'] as const;
export type BoundedActCapability = (typeof BOUNDED_ACT_CAPABILITIES)[number];

export function isBoundedActCapability(capability: unknown): capability is BoundedActCapability {
  return typeof capability === 'string' && (BOUNDED_ACT_CAPABILITIES as readonly string[]).includes(capability);
}

/** Alias used by the explicit one-click quick-grant API: the same two approval channels only. */
export const QUICK_GRANT_CAPABILITIES = BOUNDED_ACT_CAPABILITIES;
export function isQuickGrantCapability(capability: unknown): capability is BoundedActCapability {
  return isBoundedActCapability(capability);
}

/**
 * Canonical resolution audit key: `<requestId>:<tag>:<attempt>`. This preserves the existing
 * audit-correlation label format exactly; it is NOT a dedupe/uniqueness constraint and callers must
 * not use it as one. Attempt defaults to 1 (no retry accounting exists today).
 */
export function resolutionIdempotencyKey(requestId: string, tag: string, attempt: number = 1): string {
  return requestId + ':' + tag + ':' + attempt;
}
