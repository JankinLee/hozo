// DSH approval answerer bridge: in-memory pending decisions for E1 (real source action).
// Contract: attention/workspace/proposals/e1-source-action-contract.md

import type { ResolutionAuthorization } from '../core/types.js';

export type DshApprovalVerb = 'allow_once' | 'reject';
export type DshApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

export interface DshApprovalOption {
  verb: DshApprovalVerb;
  label: string;
}

export const DSH_APPROVAL_OPTIONS: ReadonlyArray<DshApprovalOption> = [
  { verb: 'allow_once', label: '允许一次' },
  { verb: 'reject', label: '拒绝' },
];

export type PendingApprovalCapability = 'dsh.approval' | 'claude.permission' | 'codex.approval';

export interface PendingApprovalView {
  capability: PendingApprovalCapability;
  options: DshApprovalOption[];
}

/** E1: one DSH user-questions answer option, mirrored from AskUserQuestionOption. */
export interface PendingQuestionOption {
  label: string;
  description?: string;
}

/** E1: one blocking DSH user question stored while the source waits for an answer. */
export interface PendingQuestionItem {
  id: string;
  question: string;
  header?: string;
  detail?: string;
  options?: PendingQuestionOption[];
  multiSelect?: boolean;
  /** Source fact: when false the source offers no free-form/custom answer; absent means allowed (DSH/Claude default). */
  allowCustom?: boolean;
}

/** E1: pending question view. Deliberately has no approval verbs or options. */
export interface PendingQuestionView {
  capability: QuestionCapability;
  questions: PendingQuestionItem[];
}

export type QuestionCapability = 'dsh.question' | 'claude.question' | 'codex.question';

/**
 * Explicit-choice channel for a generic source with an owner-configured local reply file.
 * The option verb is the source-provided option id; resolving it appends a local answer record
 * and is never presented as a native approval or a confirmed source receipt.
 */
export type BridgeChoiceCapability = 'bridge.choice';
export interface PendingChoiceOption {
  verb: string;
  label: string;
  description?: string;
  recommended?: boolean;
}
export interface PendingChoiceView {
  capability: BridgeChoiceCapability;
  origin?: 'source' | 'hozo.m10';
  options: PendingChoiceOption[];
}

// AgentOS (harness-os) exposes no decision writeback interface: it is never a pending action.
// Interrupted dispatches are read-only handoff items (see agentos-decision.ts).
export type PendingActionView = PendingApprovalView | PendingQuestionView | PendingChoiceView;

/** One item of a DSH AskUserQuestionAnswer batch. */
export interface DshQuestionAnswer {
  id: string;
  selected: string[];
  custom?: string;
}

export type DshQuestionOutcome = 'answered' | 'unavailable' | 'cancelled';

export interface DshQuestionDecision {
  outcome: DshQuestionOutcome;
  answers?: DshQuestionAnswer[];
  /** true when the server's bounded wait expired (recorded as resolution.status timeout). */
  timedOut?: boolean;
}

export type ResolveQuestionResult =
  | { ok: true; outcome: 'answered'; answers: DshQuestionAnswer[] }
  | { ok: false; reason: 'unknown' | 'invalid'; error?: string };

function copyQuestion(question: PendingQuestionItem): PendingQuestionItem {
  return {
    id: question.id,
    question: question.question,
    ...(question.header !== undefined ? { header: question.header } : {}),
    ...(question.detail !== undefined ? { detail: question.detail } : {}),
    ...(question.options !== undefined ? { options: question.options.map(option => ({
      label: option.label,
      ...(option.description !== undefined ? { description: option.description } : {}),
    })) } : {}),
    ...(question.multiSelect === true ? { multiSelect: true } : {}),
    ...(typeof question.allowCustom === 'boolean' ? { allowCustom: question.allowCustom } : {}),
  };
}

/**
 * E1: validate a complete DSH answer batch against the questions it answers.
 * Every question must be answered exactly once; a skipped question (`selected: []`
 * with no custom text) is not a complete answer here. `selected` must name offered
 * option labels, single-select accepts at most one (custom overrides it), and
 * multi-select accepts several or custom text. No partial batches are accepted.
 */
export function validateQuestionAnswers(questions: readonly PendingQuestionItem[], raw: unknown):
  | { ok: true; answers: DshQuestionAnswer[] }
  | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'answers must be an array' };
  if (raw.length !== questions.length) {
    return { ok: false, error: 'answers must contain exactly one item per question' };
  }
  const byId = new Map<string, Record<string, unknown>>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { ok: false, error: 'answer item must be an object' };
    const id = (item as Record<string, unknown>).id;
    if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'answer id must be a non-empty string' };
    if (byId.has(id)) return { ok: false, error: 'duplicate answer for question ' + id };
    byId.set(id, item as Record<string, unknown>);
  }
  const known = new Set(questions.map(question => question.id));
  for (const id of byId.keys()) {
    if (!known.has(id)) return { ok: false, error: 'unknown question ' + id };
  }
  const answers: DshQuestionAnswer[] = [];
  for (const question of questions) {
    const item = byId.get(question.id);
    if (!item) return { ok: false, error: 'question ' + question.id + ' is unanswered' };
    const selectedRaw = item.selected;
    if (!Array.isArray(selectedRaw) || selectedRaw.some(value => typeof value !== 'string')) {
      return { ok: false, error: 'selected must be an array of strings for question ' + question.id };
    }
    const selected = selectedRaw as string[];
    if (new Set(selected).size !== selected.length) {
      return { ok: false, error: 'duplicate selected option for question ' + question.id };
    }
    if (item.custom !== undefined && typeof item.custom !== 'string') {
      return { ok: false, error: 'custom must be a string for question ' + question.id };
    }
    const custom = typeof item.custom === 'string' ? item.custom.trim() : '';
    const allowCustom = question.allowCustom !== false;
    if (!allowCustom && custom) {
      return { ok: false, error: 'custom answer is not allowed for question ' + question.id };
    }
    const labels = (question.options ?? []).map(option => option.label);
    for (const value of selected) {
      if (!labels.includes(value)) {
        return { ok: false, error: 'selected value ' + JSON.stringify(value) + ' is not an option of question ' + question.id };
      }
    }
    if (question.multiSelect !== true) {
      if (selected.length > 1) return { ok: false, error: 'single-select question ' + question.id + ' accepts at most one option' };
      if (custom && selected.length > 0) {
        return { ok: false, error: 'custom answer overrides a single-select question; selected must be empty for ' + question.id };
      }
      if (!custom && selected.length === 0) return { ok: false, error: 'question ' + question.id + ' is unanswered' };
    } else if (selected.length === 0 && !custom) {
      return { ok: false, error: 'question ' + question.id + ' is unanswered' };
    }
    const answer: DshQuestionAnswer = { id: question.id, selected: [...selected] };
    if (custom) answer.custom = custom;
    answers.push(answer);
  }
  return { ok: true, answers };
}

export interface DshApprovalDecision {
  verb?: DshApprovalVerb;
  outcome: DshApprovalOutcome;
  /** omitted user clicks remain 'user' by legacy; auto bounded_act decisions set 'a_attn'. */
  by?: 'user' | 'a_attn';
  authorization?: ResolutionAuthorization;
  /** true when the client wait timer expired (recorded as resolution.status timeout). */
  timedOut?: boolean;
}

export type ResolveApprovalResult =
  | { ok: true; outcome: DshApprovalOutcome }
  | { ok: false; reason: 'unknown' | 'invalid' };

interface PendingEntry {
  requestId: string;
  capability: PendingApprovalCapability;
  resolve: (decision: DshApprovalDecision) => void;
  promise: Promise<DshApprovalDecision>;
}

interface PendingQuestionEntry {
  requestId: string;
  capability: QuestionCapability;
  questions: PendingQuestionItem[];
  resolve: (decision: DshQuestionDecision) => void;
  promise: Promise<DshQuestionDecision>;
}

export function dshApprovalOutcome(verb: DshApprovalVerb): DshApprovalOutcome {
  return verb === 'allow_once' ? 'allowed-once' : 'rejected';
}

/** One in-memory pending approval per request; no persistence yet (E1.b slice). */
export class DshApprovalBroker {
  private readonly waiting = new Map<string, PendingEntry>();
  private readonly questionWaiting = new Map<string, PendingQuestionEntry>();

  open(requestId: string, capability: PendingApprovalCapability = 'dsh.approval'): { promise: Promise<DshApprovalDecision>; cancel: () => void; timeout: () => void } | null {
    if (this.waiting.has(requestId) || this.questionWaiting.has(requestId)) return null;
    let resolve!: (decision: DshApprovalDecision) => void;
    const promise = new Promise<DshApprovalDecision>((r) => { resolve = r; });
    this.waiting.set(requestId, { requestId, capability, resolve, promise });
    return { promise, cancel: () => { this.cancel(requestId); }, timeout: () => { this.timeout(requestId); } };
  }

  /** E1: open one blocking question gate. Never auto-resolved by actionGrants. */
  openQuestion(requestId: string, questions: readonly PendingQuestionItem[], capability: QuestionCapability = 'dsh.question'): { promise: Promise<DshQuestionDecision>; cancel: () => void; timeout: () => void } | null {
    if (this.waiting.has(requestId) || this.questionWaiting.has(requestId)) return null;
    if (questions.length === 0) return null;
    let resolve!: (decision: DshQuestionDecision) => void;
    const promise = new Promise<DshQuestionDecision>((r) => { resolve = r; });
    this.questionWaiting.set(requestId, { requestId, capability, questions: questions.map(copyQuestion), resolve, promise });
    return { promise, cancel: () => { this.cancel(requestId); }, timeout: () => { this.timeout(requestId); } };
  }

  /** Wait on an already-pending request (e.g. duplicate Claude hook deliveries); does not open a second gate. */
  attach(requestId: string): { promise: Promise<DshApprovalDecision>; cancel: () => void; timeout: () => void } | null {
    const entry = this.waiting.get(requestId);
    if (!entry) return null;
    return { promise: entry.promise, cancel: () => { this.cancel(requestId); }, timeout: () => { this.timeout(requestId); } };
  }

  /**
   * Wait on an already-pending question without owning, cancelling or timing out the original gate
   * (duplicate source hook deliveries). The returned promise settles with the original user answer,
   * original timeout or original cancel; a duplicate disconnect never disturbs the original wait.
   */
  attachQuestion(requestId: string): { promise: Promise<DshQuestionDecision>; cancel: () => void; timeout: () => void } | null {
    const entry = this.questionWaiting.get(requestId);
    if (!entry) return null;
    return { promise: entry.promise, cancel: () => {}, timeout: () => {} };
  }

  view(requestId: string): PendingActionView | null {
    const question = this.questionWaiting.get(requestId);
    if (question) return { capability: question.capability, questions: question.questions.map(copyQuestion) };
    const entry = this.waiting.get(requestId);
    if (!entry) return null;
    return { capability: entry.capability, options: [...DSH_APPROVAL_OPTIONS] };
  }

  has(requestId: string): boolean {
    return this.waiting.has(requestId) || this.questionWaiting.has(requestId);
  }

  resolve(requestId: string, verb: string): ResolveApprovalResult {
    if (verb !== 'allow_once' && verb !== 'reject') return { ok: false, reason: 'invalid' };
    const entry = this.waiting.get(requestId);
    if (!entry && this.questionWaiting.has(requestId)) return { ok: false, reason: 'invalid' };
    if (!entry) return { ok: false, reason: 'unknown' };
    this.waiting.delete(requestId);
    const outcome = dshApprovalOutcome(verb);
    entry.resolve({ verb, outcome, by: 'user' });
    return { ok: true, outcome };
  }

  /** E1: resolve a pending question gate with a fully validated answer batch. */
  resolveQuestion(requestId: string, answers: unknown): ResolveQuestionResult {
    const entry = this.questionWaiting.get(requestId);
    if (!entry) return { ok: false, reason: this.waiting.has(requestId) ? 'invalid' : 'unknown' };
    const checked = validateQuestionAnswers(entry.questions, answers);
    if (!checked.ok) return { ok: false, reason: 'invalid', error: checked.error };
    this.questionWaiting.delete(requestId);
    entry.resolve({ outcome: 'answered', answers: checked.answers });
    return { ok: true, outcome: 'answered', answers: checked.answers };
  }

  /** A_attn bounded_act (A3): resolve only with the specific grant chosen by the daemon. */
  auto(requestId: string, verb: DshApprovalVerb, authorization: ResolutionAuthorization): ResolveApprovalResult {
    const entry = this.waiting.get(requestId);
    if (!entry) return { ok: false, reason: 'unknown' };
    this.waiting.delete(requestId);
    const outcome = dshApprovalOutcome(verb);
    entry.resolve({ verb, outcome, by: 'a_attn', authorization });
    return { ok: true, outcome };
  }

  /** The source withdrew the request (abort / disconnect): not a user decision. */
  cancel(requestId: string): boolean {
    const entry = this.waiting.get(requestId);
    if (entry) {
      this.waiting.delete(requestId);
      entry.resolve({ outcome: 'cancelled' });
      return true;
    }
    const question = this.questionWaiting.get(requestId);
    if (!question) return false;
    this.questionWaiting.delete(requestId);
    question.resolve({ outcome: 'cancelled' });
    return true;
  }

  /** Client wait expired: fail closed, but keep the audit distinct from a user cancel. */
  timeout(requestId: string): boolean {
    const entry = this.waiting.get(requestId);
    if (entry) {
      this.waiting.delete(requestId);
      entry.resolve({ outcome: 'unavailable', timedOut: true });
      return true;
    }
    const question = this.questionWaiting.get(requestId);
    if (!question) return false;
    this.questionWaiting.delete(requestId);
    question.resolve({ outcome: 'unavailable', timedOut: true });
    return true;
  }

  pendingIds(): string[] {
    return [...this.waiting.keys(), ...this.questionWaiting.keys()];
  }
}
