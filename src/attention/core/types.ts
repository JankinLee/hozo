export type RequestClass = 'decide' | 'deadline' | 'signal' | 'outcome';
export type Disposition = 'accept' | 'reject' | 'return';
/** Historical ledger token, accepted only by readers/snapshots; active producers never emit it. */
export type StoredDisposition = Disposition | 'absorb';
export type Release = 'self_heal' | 'wait' | 'n/a';
export type Execution = 'self' | 'delegate' | 'human' | 'n/a';
export type Form = 'now' | 'batch' | 'defer';
export type Visibility = 'surfaced' | 'listed' | 'absorbed';

/** One explicit choice supplied by a source that has an owner-configured local reply channel. */
export interface AttentionOption {
  id: string;
  label: string;
  description?: string;
}

export interface AttentionRequest {
  id: string;
  source: string;
  /** Short display preview (often a 400-char clip). Never the only text A_hozo may judge from. */
  summary: string;
  /**
   * Complete source-provided natural-language evidence (e.g. the full last assistant message, the full visible
   * approval explanation, the visible question text, a full Claude notification message). This is the text
   * A_hozo judges from; `summary` stays a display preview. Only user/source-readable text belongs here —
   * never tokens, raw tool arguments/tool input, hidden config or unknown payload keys. Present only when the
   * display preview would truncate or drop source content; short previews are not duplicated here.
   * For a merged request the latest snapshot may carry the complete text of every merged member, labelled
   * per member; the raw per-event request snapshots remain in the append-only ledger.
   */
  evidenceText?: string;
  /**
   * Optional structured choices from a source with an explicit reply channel. They are display and
   * Owner-selection data only: never an instruction, authority, approval or source receipt.
   */
  options?: AttentionOption[];
  class: RequestClass;
  priority: number;
  bucket?: 'exception' | 'monitor' | 'investment';
  kind?: 'decision' | 'task' | 'status' | 'error';
  deadline?: string;
  irreversible?: boolean;
  receivedAt?: string;
  evidenceRefs?: string[];
  rootCause?: string;
  scope?: string[];
  oracle?: string;
  grounds?: { analyzed?: string[]; impacts?: string[]; options?: number };
  provenance?: 'agent_output' | 'agent_request';
  /** 来源侧的稳定引用（用于把一次处理回写给真实 source）；不得存敏感 token。 */
  sourceRef?: Record<string, unknown>;
  /** Source-action requests must not be folded into a same-summary duplicate. */
  noMerge?: boolean;
}

export interface VFactors {
  disagreement: number;
  monitor: number;
  option: number;
  risk: number;
}

export type RequestIntent = 'decision' | 'status_sync' | 'goal_blocked' | 'stalled_task' | 'outcome_report' | 'error_report';
export type M10Sufficiency = 'sufficient' | 'self_gather_required' | 'source_analysis_required' | 'value_tradeoff';
export interface M10Path { label: string; impact: string; grounds: string[]; recommended?: boolean; }
export interface M10Assessment {
  sufficiency: M10Sufficiency;
  grounds: { analyzed: string[]; impacts: string[]; missing: string[]; evidenceRefs?: string[] };
  gather?: { need: string[] };
  paths?: M10Path[];
  recommendation?: string;
  rationale: string;
  /** 0 = initial assessment, 1 = after the single bounded local self-gather. */
  round?: number;
  /** Hozo-owned local facts offered for a self-gather pass (audit of what was gathered). */
  gathered?: string[];
}
export interface UrgencyAssessment { immediate: boolean; evidence: string[]; confidence?: number; }

/** What the source claims about completion/delivery/progress (never a verified result). */
export type ClaimAsserted = 'completed' | 'partial' | 'failed' | 'status_only';
/** How far the provided context supports that claim (never a source receipt or independent acceptance). */
export type ClaimBasis = 'source_assertion' | 'context_evidence' | 'contradicted';
/** A_hozo's read of a declared completion/delivery/progress claim. Presentation/audit information only:
 *  it never changes class/M10/urgency and is never consumed for authorization, actions, source returns or receipts. */
export interface ClaimAssessment {
  /** Only what the source asserted: completed, partial, failed, or progress/status only. */
  asserted: ClaimAsserted;
  /** source_assertion = source self-report only (default when unverifiable); context_evidence = provided context
   *  actually supports it; contradicted = context evidence conflicts with it. */
  basis: ClaimBasis;
  /** Optional references that must exist in the provided context. */
  evidenceRefs?: string[];
  note?: string;
}

export interface JudgeSnapshot {
  confidence?: number;
  class: RequestClass;
  priority: number;
  kind?: 'decision' | 'task' | 'status' | 'error';
  v: VFactors;
  form: Form;
  rationale: string;
  /** Who produced this snapshot: a real/stubbed LLM judge ('llm') or the model-less rule fallback ('rule').
   *  Outcome auto-absorb is only allowed for trusted model-backed judgments; legacy snapshots without
   *  this field are treated as LLM judgments. */
  origin?: 'llm' | 'rule';
  /** Semantic Frame boundary judged for this request; absent means the judge did not classify one. */
  boundary?: 'never' | 'outOfScope' | 'notManaged';
  /** The Frame item the judge matched for audit; never trusted as an instruction. */
  boundaryItem?: string;
  /** Audit manifest of the ContextPack actually offered to this stage (no prompt text). */
  context?: StageContextAudit;
  /** Semantic intent judged from the request (non-standard requests are no longer forced into one bucket). */
  intent?: RequestIntent;
  /** M10 decision-sufficiency assessment; present for new LLM judgments of real decisions. */
  m10?: M10Assessment;
  /** Evidence-based urgency; source waiting/transport deadlines are inputs, not merit. */
  urgency?: UrgencyAssessment;
  /** Optional source-claim credibility read (DSH turn_end reason=completed, "已完成/测试通过/已交付" text).
   *  Presentation/audit only: never a verified delivery, source receipt, or action/return authorization. */
  claimAssessment?: ClaimAssessment;
}

export interface StageContextSectionAudit {
  id: 'request' | 'frame' | 'memory' | 'cards' | 'evidence';
  budget: number;
  /** Characters included after clipping. */
  chars: number;
  /** Characters produced before clipping. */
  rawChars: number;
  omittedChars: number;
  truncated: boolean;
  hash: string;
}

export interface StageContextAudit {
  stage: 'judge' | 'prepare';
  totalChars: number;
  maxChars: number;
  sections: StageContextSectionAudit[];
}

export interface AttentionStageReadiness {
  stage: 'judge' | 'prepare';
  ready: boolean;
  provider: string;
  modelId: string;
  key: boolean;
  reason?: string;
}

/** Whether both attention LLM stages are usable real (non-mock, key-present) models. */
export interface AttentionModelReadiness {
  judge: AttentionStageReadiness;
  prepare: AttentionStageReadiness;
  ready: boolean;
  reason?: string;
}

export interface Window {
  id: string;
  start: string;
  end: string;
  depth: 'deep' | 'medium' | 'glance';
  days?: string[];
}

export interface PriorityRule {
  class: RequestClass;
  minPriority: number;
}

export type AutonomyLevel = 0 | 1 | 2 | 3;
export interface AutonomyEvidence {
  samples?: number;
  regretRate?: number;
  note?: string;
  /** server-derived: distinct requests with at least one inferred regret */
  regretRequests?: number;
  /** server-derived: counts per inferred regret signal (pull_now / unpull / defer / edited / ignore) */
  regretSignals?: Record<string, number>;
  /** server-derived timestamp of the ledger read that produced this evidence */
  derivedAt?: string;
}
export interface AutonomyActionGrant {
  /** source-action capability id, e.g. 'dsh.approval' */
  capability: string;
  /** allowed verb for that capability, e.g. 'allow_once' | 'reject' */
  verb: string;
  /** optional source-side allowlist (for dsh.approval: tool name) */
  toolNames?: string[];
  /** optional confirmed policy that backs this grant */
  policyId?: string;
  expiresAt?: string;
  grantedAt?: string;
}
export interface AutonomyGrant { level: AutonomyLevel; evidence?: AutonomyEvidence; grantedAt?: string; actionGrants?: AutonomyActionGrant[]; }
export interface AutonomyAudit { level: AutonomyLevel; capability: string; allowed: boolean; }

/** N3 calibration: computed from ledger-derived memories. Held capabilities are withheld for this allocation only. */
export interface AutonomyCalibrationEntry { capability: string; memoryId: string; reason: string; }
export interface AutonomyCalibration { held: AutonomyCalibrationEntry[]; }
export const EMPTY_AUTONOMY_CALIBRATION: AutonomyCalibration = { held: [] };

export interface Frame {
  domain: string;
  version: number;
  status: 'draft' | 'active';
  phase?: string;
  asOf?: string;
  reviewDue?: string;
  todo: unknown[];
  goal: unknown[];
  inScope: unknown[];
  outOfScope: string[];
  never: string[];
  notManaged: string[];
  windows: Window[];
  budget?: Record<string, number>;
  quiet?: Array<{ start: string; end: string; days?: string[] }>;
  allocation?: { reserve?: Record<string, number>; borrow?: boolean };
  autonomy?: AutonomyGrant;
  priorityRules: PriorityRule[];
  /** Explicit Frame capability authorization (C/D side-effect capabilities only; baseline A capabilities need no grant). */
  capabilityGrants?: CapabilityGrant[];
  raw: Record<string, unknown>;
}

export interface CapabilityGrant {
  /** Stable capability id from the code-held catalog, e.g. 'm10.source_return'. */
  id: string;
  /** Provenance marker such as 'preset:general' for preset defaults; absent = explicit Frame grant. */
  grantedBy?: string;
  grantedAt?: string;
  evidenceRefs?: string[];
}

/** Identity of the Frame contract used for a Judge, Prepare or held evaluation. */
export interface FrameRef {
  domain: string;
  version: number;
  /** SHA-256 of the canonical Frame contract content. */
  hash: string;
}

export interface Allocation {
  requestIds: string[];
  windowId?: string;
  windowDate?: string;
  disposition: StoredDisposition;
  release: Release;
  execution: Execution;
  form: Form;
  priority: number;
  visibility: Visibility;
  mergedFrom: string[];
  policyRef?: string;
  /** set only when a confirmed learning optimization changed this allocation */
  learningOptimizationId?: string;
  priorRefs: string[];
  revision?: number;
  cutRef?: string;
  urgent?: boolean;
  pulledNow?: boolean;
  bucket?: 'exception' | 'monitor' | 'investment';
  autonomy?: AutonomyAudit;
  /** N3 calibration audit: capabilities withheld for this allocation + memories that caused it. */
  calibration?: { held: string[]; memoryIds: string[] };
  v?: VFactors;
  /** Human-attention effort estimate c_i used during allocation (attention units, not money/tokens). */
  cost?: number;
  /** v total divided by c_i; recorded so v/c use is auditable and replayable. */
  valueDensity?: number;
  /** M10 decision gate + assessment copied from the Judge snapshot for audit/presentation. */
  decision?: {
    intent?: RequestIntent;
    m10Mode?: M10Sufficiency | 'not_applicable' | 'unassessed';
    assessment?: M10Assessment;
    requiresUserChoice?: boolean;
  };
  /** Evidence strings supporting an urgent judgement (never source waiting alone). */
  urgentBasis?: string[];
  reason: string;
  decidedAt: string;
}

export type ActionLevel = 'L1' | 'L2' | 'L3';

/** N3 scoped learning identity: optional effective features (class/kind) for matching and supersession. */
export interface LearningScope { class?: RequestClass; kind?: string }

/** E1 source-action resolution (see proposals/e1-source-action-contract.md). */
export type ResolutionStatus = 'submitted' | 'succeeded' | 'failed' | 'cancelled' | 'unavailable' | 'timeout' | 'returned_to_source';
export interface ResolutionReceipt {
  at: string;
  source: string;
  outcome?: string;
  externalId?: string;
  detail?: string;
}
export interface ResolutionAuthorization {
  level: AutonomyLevel;
  capability: string;
  allowed: boolean;
  grantCapability?: string;
  grantVerb?: string;
  policyId?: string;
}
/** Content-free DSH question choice signal (N3). No answer text / digest. */
export interface ResolutionChoice {
  questionCount: number;
  customCount: number;
  choiceDiffered: boolean;
}
export interface ResolutionRecord {
  id: string;
  requestId: string;
  /** user verb; omitted when the source cancels before a decision. */
  verb?: string;
  /** Human-readable selected option label for bridge.choice (display only; never evidence). */
  verbLabel?: string;
  /** omitted when the source cancels/fails before any user decision. */
  by?: 'user' | 'a_attn';
  capability: string;
  status: ResolutionStatus;
  attempt: number;
  idempotencyKey: string;
  at: string;
  settledAt?: string;
  receipt?: ResolutionReceipt;
  /** set only when A_attn resolved via bounded_act (a3); user clicks have no authorization */
  authorization?: ResolutionAuthorization;
  error?: string;
  /** E1 source-writeback failure class (e.g. conflict, timeout, network_error, invalid_receipt). */
  errorCode?: string;
  /** E1 source-writeback upstream HTTP status, when the source replied with one. */
  httpStatus?: number;
  /** N3 content-free DSH question choice (no answers text). */
  choice?: ResolutionChoice;
  /** Restart recovery: a decision was submitted by a previous daemon process and its source acknowledgement can no longer be observed by this process. Terminal for archive only; never success or a receipt. */
  unconfirmedAfterRestart?: true;
  /** M10 source-return feedback delivery evidence; never treated as allow/execute authority. */
  m10Feedback?: {
    channel: 'claude.permission_deny_message' | 'dsh.agent_inject';
    textSha256: string;
    state: 'pending' | 'delivered' | 'failed';
    at?: string;
    sourceAck?: boolean;
  };
}

/** R14: durable Hozo→DSH reply outbox. replyId is sent to DSH as the session/prompt requestId. */
export type DshReplyStatus = 'submitted' | 'accepted' | 'completed' | 'failed' | 'timeout';
export interface DshReplyRecord {
  /** Hozo-minted reply identity; equals the DSH SessionPromptRequest.requestId. */
  replyId: string;
  /** Attention request (DSH turn_end item) this reply is handling. */
  itemId: string;
  /** DSH Session that receives the reply. */
  sessionId: string;
  /** Immutable user-authored text sent as text content. */
  text: string;
  state: DshReplyStatus;
  at: string;
  updatedAt: string;
  acceptedAt?: string;
  completedAt?: string;
  turn?: number;
  /** turn/end reason.kind observed for the correlated turn. */
  reason?: string;
  errorCode?: string;
  error?: string;
}

/** R16: durable Hozo→Claude Code CLI reply outbox. Claude has no upstream idempotency key. */
export type ClaudeReplyStatus = 'submitting' | 'running' | 'succeeded' | 'failed' | 'unconfirmed';
export interface ClaudeReplyRecord {
  /** Hozo-minted internal identity; never sent to Claude. */
  replyId: string;
  /** Attention request (Claude Stop item) this reply is handling. */
  itemId: string;
  /** Session UUID resumed by `claude --resume`; the CLI output session_id must match it. */
  sessionId: string;
  /** Validated absolute working directory from the Claude Stop hook payload. */
  cwd: string;
  /** Immutable user-authored reply text, written to stdin (never argv). */
  text: string;
  state: ClaudeReplyStatus;
  at: string;
  updatedAt: string;
  startedAt?: string;
  /** Set when stream-json system/init was observed. */
  initAt?: string;
  /** session_id from stream-json system/init (kept separately for mismatch audit). */
  initSessionId?: string;
  /** session_id from the terminal result event (kept separately for mismatch audit). */
  resultSessionId?: string;
  finishedAt?: string;
  /** Actual session_id reported by Claude init/result (equal to sessionId on success). */
  actualSessionId?: string;
  exitCode?: number | null;
  resultSubtype?: string;
  isError?: boolean;
  /** Truncated final text from the terminal result message (diagnostic only). */
  resultSummary?: string;
  permissionDenials?: number;
  errorCode?: string;
  error?: string;
}

/** G1: durable Hozo→Codex app-server reply state. Text is user-authored; state only tracks a new turn on an existing thread. */
export type CodexReplyStatus = 'submitting' | 'running' | 'succeeded' | 'failed' | 'unconfirmed';
export interface CodexReplyRecord {
  /** Hozo-minted reply identity (never a Codex idempotency key). */
  replyId: string;
  /** Attention request (Codex transcript turn-end item) this reply is handling. */
  itemId: string;
  /** Codex app-server thread id (from the transcript session_meta or the attacher's unique mapping). */
  threadId: string;
  /** Codex session id from the transcript card (sourceRef.sessionId). */
  sessionId: string;
  /** Immutable user-authored text sent as the new turn input. */
  text: string;
  state: CodexReplyStatus;
  at: string;
  updatedAt: string;
  /** Set after turn/start returned a turnId. */
  startedAt?: string;
  /** turnId returned by turn/start (correlation key with turn/completed). */
  turnId?: string;
  /** Raw source turn status observed at turn/completed (completed/failed/interrupted/...). */
  turnStatus?: string;
  completedAt?: string;
  finishedAt?: string;
  errorCode?: string;
  error?: string;
}

export interface Cut {
  inside: string[];
  outside: string[];
  withheld: string[];
  basis: string[];
  refs?: string[];
}

export interface Distinction {
  id: string;
  requestId: string;
  at: string;
  cut: 'allocation';
  frameRef: string;
  inside: string[];
  outside: string[];
  assumptions: string[];
  withheld: string[];
  basis: 'rule' | 'llm' | 'human';
  judge?: JudgeSnapshot;
  cutR?: Cut;
  cutI?: Cut;
  cutJ?: Cut;
  cutH?: Cut;
}

export interface ActionRecord {
  level: ActionLevel;
  kind: string;
  status: 'executed' | 'denied';
  detail?: string;
  dryRun?: boolean;
}

import type { EscapeHit } from './escape.js';

export type RegretKind = 'should_not_show' | 'should_show' | 'wrong_form' | 'wrong_time' | 'wrong_merge' | 'other';
export interface RegretRecord {
  type: RegretKind;
  note?: string;
  cutHash?: string;
}

export interface ActionProposal {
  token: string;
  requestId: string;
  level: 'L2';
  kind: string;
  preview: string;
  payload: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
}

export type PreparedKind = 'decision_brief' | 'return_note' | 'digest_line' | 'reject_note' | 'signal_line';

export type TransformKind = 'merge' | 'progressive' | 'absorb' | 'defer';

export interface DisclosurePlan {
  level: 'signal' | 'summary' | 'detail';
  withheld: string[];
  next?: 'summary' | 'detail';
}

export interface TransformPlan {
  kind: TransformKind;
  source?: 'rule' | 'llm';
  reason: string;
  withheld: string[];
  mergedFrom?: string[];
  windowId?: string;
  disclosure?: DisclosurePlan;
}

export interface PackSummary {
  goalId: string;
  state: string;
  asOf: string;
  changed: number;
  open: number;
}

export interface PreparedAction {
  requestId: string;
  kind: PreparedKind;
  content: string;
  createdAt: string;
  policyRef?: string;
  engine?: 'template' | 'llm';
  pack?: PackSummary;
  transform?: TransformPlan;
  /** Read-only Dozing-cat card ids offered to Prepare (generic references; not user memory or rules). */
  references?: string[];
  /** set only when produced through the granted prepare_context capability (not manual disclose/CLI) */
  autonomy?: AutonomyAudit;
}

export type ArchiveScope = 'request' | 'source_session';
export type ArchiveReason = 'manual_archive' | 'legacy_local_cleanup';
/** Append-only archive lifecycle event. Legacy held_archive remains readable; archive never deletes or rewrites history. */
export interface ArchiveEvent {
  kind: 'archive';
  at: string;
  archiveId: string;
  triggerRequestId: string;
  requestIds: string[];
  scope: ArchiveScope;
  actor: 'user';
  reason: ArchiveReason;
  source?: string;
  sessionId?: string;
  operationId?: string;
}

export type LedgerEvent =
  | { kind: 'request_received'; at: string; request: AttentionRequest }
  | { kind: 'allocation'; at: string; allocation: Allocation }
  | { kind: 'delivery'; at: string; requestId: string; form: Form; edited?: boolean; override?: boolean; editedText?: string; pack?: PackSummary; windowArrival?: boolean }
  | { kind: 'acted'; at: string; requestId: string; form: Form; edited?: boolean; override?: boolean; editedText?: string; pack?: PackSummary }
  | { kind: 'autonomy'; at: string; action: 'grant' | 'revoke' | 'change'; level: AutonomyLevel; evidence?: AutonomyEvidence; actionGrants?: AutonomyActionGrant[]; addedActionGrants?: AutonomyActionGrant[]; removedActionGrants?: AutonomyActionGrant[]; by: 'user'; txId?: string }
  | { kind: 'delivery_blocked'; at: string; requestId: string; form: Form; reason: string; spend: { deepUsed: number; glanceUsed: number; interruptionsLastHour: number } }
  | { kind: 'surfaced'; at: string; requestId: string; windowId?: string }
  | { kind: 'defer'; at: string; requestId: string; reason?: string; until?: string }
  | { kind: 'merge'; at: string; requestIds: string[]; into: string }
  | { kind: 'policy_hit'; at: string; policyId: string; requestId: string }
  | { kind: 'prepared'; at: string; requestId: string; prepared: PreparedAction; frameRef?: FrameRef }
  | { kind: 'judge'; at: string; requestId: string; judged: JudgeSnapshot; frameRef?: FrameRef }
  | { kind: 'distinction'; at: string; distinction: Distinction }
  | { kind: 'action'; at: string; requestId: string; action: ActionRecord }
  | { kind: 'regret'; at: string; requestId: string; regret: RegretRecord }
  | { kind: 'escapes'; at: string; requestId: string; hits: EscapeHit[] }
  | { kind: 'action_proposed'; at: string; proposal: ActionProposal }
  | { kind: 'action_denied'; at: string; token: string; reason?: string }
  | { kind: 'resurface'; at: string; requestId: string }
  | { kind: 'unpull'; at: string; requestId: string }
  | { kind: 'ignore'; at: string; requestId: string }
  /** Confirmed learning hypothesis. Applies while allocation.decidedAt <= expiresAt; legacy events without a valid expiresAt are inactive. */
  | { kind: 'learning_applied'; at: string; optimizationId: string; proposalId?: string; target: 'window' | 'cutJ'; cutType?: RegretKind; source?: string; expiresAt?: string; scope?: LearningScope; memoryId?: string }
  | { kind: 'learning_revoked'; at: string; optimizationId: string; reason?: string }
  | { kind: 'frame_changed'; at: string; version: number; reason?: string; txId?: string }
  | { kind: 'resolution'; at: string; resolution: ResolutionRecord }
  | { kind: 'dsh_reply'; at: string; reply: DshReplyRecord }
  | { kind: 'claude_reply'; at: string; reply: ClaudeReplyRecord }
  | { kind: 'codex_reply'; at: string; reply: CodexReplyRecord }
  /** N3: memories injected into a judge/prepare prompt (self-exposure guard input; not evidence). */
  | { kind: 'memory_exposure'; at: string; requestId: string; stage: 'judge' | 'prepare' | 'recall'; memoryIds: string[] }
  /** A source event held because Hozo/A_attn is not ready; no attention allocation exists until evaluated+released. */
  | { kind: 'held'; at: string; requestId: string; reason: 'model_unavailable' | 'frame_not_defined' }
  /** A_attn evaluation of a held request (Judge/Prepare/allocation preview); still not surfaced until release. */
  | { kind: 'held_eval'; at: string; requestId: string; allocation: Allocation; prepared?: PreparedAction; frameRef?: FrameRef }
  /** User released a held request into the normal attention surface. */
  | { kind: 'held_release'; at: string; requestId: string }
  /** User archived a held request without surfacing it (legacy read-compatible; new archive writes use kind 'archive'). */
  | { kind: 'held_archive'; at: string; requestId: string }
  /** A_hozo advanced a held/legacy item into its normal lifecycle once models were ready (append-only; old events untouched). */
  | { kind: 'held_transition'; at: string; requestId: string; from: 'held' | 'held_eval' | 'legacy_unavailable'; outcome: 'admitted' | 'needs_repair' | 'legacy_source_blocked'; by: 'a_hozo'; reason?: string }
  /** Manual archive of a request or all records of one source session; overlay that removes items from the attention surface only. */
  | ArchiveEvent
  /** Memory tool operation audit (metadata only: no memory content, no search query). */
  | { kind: 'memory_op'; at: string; requestId: string; stage?: 'judge' | 'prepare'; op: 'save' | 'delete' | 'search' | 'read' | 'list' | 'lint'; ok: boolean; mutating: boolean; filename?: string; code?: string }
  /** N3: audit of a calibration hold applied to an allocation. */
  | { kind: 'calibration_hold'; at: string; requestId: string; capability: string; memoryIds: string[]; reason: string }
  /** N3: user acknowledgement / retirement of a derived memory. */
  | { kind: 'memory_feedback'; at: string; memoryId: string; action: 'ack' | 'retire'; by: 'user' };
