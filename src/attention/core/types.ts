export type RequestClass = 'decide' | 'deadline' | 'signal' | 'outcome';
export type Disposition = 'accept' | 'reject' | 'return' | 'absorb';
export type Release = 'self_heal' | 'wait' | 'n/a';
export type Execution = 'self' | 'delegate' | 'human' | 'n/a';
export type Form = 'now' | 'batch' | 'defer';
export type Visibility = 'surfaced' | 'listed' | 'absorbed';

export interface AttentionRequest {
  id: string;
  source: string;
  summary: string;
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
  raw: Record<string, unknown>;
}

export interface Allocation {
  requestIds: string[];
  windowId?: string;
  windowDate?: string;
  disposition: Disposition;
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
  reason: string;
  decidedAt: string;
}

export type ActionLevel = 'L1' | 'L2' | 'L3';

/** N3 scoped learning identity: optional effective features (class/kind) for matching and supersession. */
export interface LearningScope { class?: RequestClass; kind?: string }

/** E1 source-action resolution (see proposals/e1-source-action-contract.md). */
export type ResolutionStatus = 'submitted' | 'succeeded' | 'failed' | 'cancelled' | 'unavailable' | 'timeout';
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
  /** set only when produced through the granted prepare_context capability (not manual disclose/CLI) */
  autonomy?: AutonomyAudit;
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
  | { kind: 'prepared'; at: string; requestId: string; prepared: PreparedAction }
  | { kind: 'judge'; at: string; requestId: string; judged: JudgeSnapshot }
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
  /** N3: memories injected into a judge/prepare prompt (self-exposure guard input; not evidence). */
  | { kind: 'memory_exposure'; at: string; requestId: string; stage: 'judge' | 'prepare' | 'recall'; memoryIds: string[] }
  /** N3: audit of a calibration hold applied to an allocation. */
  | { kind: 'calibration_hold'; at: string; requestId: string; capability: string; memoryIds: string[]; reason: string }
  /** N3: user acknowledgement / retirement of a derived memory. */
  | { kind: 'memory_feedback'; at: string; memoryId: string; action: 'ack' | 'retire'; by: 'user' };
