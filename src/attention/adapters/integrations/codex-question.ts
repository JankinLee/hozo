import { createHash, randomUUID } from 'node:crypto';
import type { AttentionRequest, ResolutionChoice, ResolutionRecord } from '../../core/types.js';
import {
  CODEX_QUESTION_CAPABILITY,
  CODEX_QUESTION_OUTCOMES,
  isCodexTerminalResolution,
} from '../../core/codex-approval-outcomes.js';
import type {
  DshApprovalBroker,
  DshQuestionAnswer,
  PendingQuestionItem,
} from '../approval-bridge.js';
import { Ledger } from '../../infrastructure/ledger.js';
import { resolutionIdempotencyKey } from '../../core/source-action-contract.js';
import {
  CODEX_USER_INPUT_METHOD,
  CodexAppServerError,
  type CodexJsonRpcId,
  type CodexNormalizedEvent,
  type CodexTurnCompletedEvent,
  type CodexUserInputAnswers,
  type CodexUserInputQuestion,
  type CodexUserInputRequestEvent,
} from './codex-app-server.js';

/** How long submitted Codex answers wait for serverRequest/resolved before the outcome is marked unconfirmed. */
export const CODEX_QUESTION_OUTCOME_TTL_MS = 60 * 60_000;

export { CODEX_QUESTION_CAPABILITY, CODEX_QUESTION_OUTCOMES };

export type CodexQuestionDetachReason = 'connection-lost' | 'source-disabled' | 'daemon-close';

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function rpcEntryKey(threadId: string, id: CodexJsonRpcId): string {
  return threadId + '\u0000' + (typeof id === 'number' ? 'n:' : 's:') + String(id);
}
function turnKey(threadId: string, turnId: string): string {
  return threadId + '\u0000' + turnId;
}
function safeStatus(status: unknown): string {
  if (typeof status !== 'string' || status.length === 0) return 'missing';
  return /^[A-Za-z0-9_-]{1,40}$/.test(status) ? status : 'unknown';
}
function detachDetail(reason: CodexQuestionDetachReason): string {
  if (reason === 'source-disabled') return 'The Codex source was disabled or detached';
  if (reason === 'daemon-close') return 'The Hozo daemon closed its Codex attachment';
  return 'The Codex app-server connection closed';
}

/** Stable Hozo request id derived from the adapter's local business key (never a protocol id). */
export function codexQuestionRequestId(event: Pick<CodexUserInputRequestEvent, 'businessKey' | 'businessId'>): string {
  const basis = typeof event.businessKey === 'string' && event.businessKey.length > 0 ? event.businessKey : event.businessId;
  return 'codex:question:' + createHash('sha256').update(basis).digest('hex').slice(0, 32);
}

export type CodexQuestionAdmission =
  | { ok: true; questions: PendingQuestionItem[] }
  | { ok: false; reason: 'not_user_input' | 'empty_questions' | 'invalid_question' | 'secret_question' | 'empty_question_text' | 'missing_options' | 'invalid_options' | 'duplicate_question_id' | 'duplicate_option_label' };

/**
 * Fail-closed admission gate for item/tool/requestUserInput. Secret questions are never claimed or
 * displayed as plaintext; malformed/option-less structures stay with the native/other clients. Every
 * claimed question keeps its full visible header/question/options and the source fact of whether a
 * custom ("Other") answer is allowed. Codex questions are single-answer; there is no multiSelect.
 */
export function codexQuestionAdmission(event: CodexUserInputRequestEvent): CodexQuestionAdmission {
  if (event.method !== CODEX_USER_INPUT_METHOD) return { ok: false, reason: 'not_user_input' };
  const raw = Array.isArray(event.questions) ? event.questions : [];
  if (raw.length === 0) return { ok: false, reason: 'empty_questions' };
  const ids = new Set<string>();
  const questions: PendingQuestionItem[] = [];
  for (const question of raw) {
    if (!question || typeof question !== 'object') return { ok: false, reason: 'invalid_question' };
    const id = typeof question.id === 'string' ? question.id : '';
    if (id.trim().length === 0) return { ok: false, reason: 'invalid_question' };
    if (ids.has(id)) return { ok: false, reason: 'duplicate_question_id' };
    ids.add(id);
    if (question.isSecret === true) return { ok: false, reason: 'secret_question' };
    if (typeof question.question !== 'string' || question.question.trim().length === 0) return { ok: false, reason: 'empty_question_text' };
    if (question.header !== undefined && typeof question.header !== 'string') return { ok: false, reason: 'invalid_question' };
    if (!Array.isArray(question.options) || question.options.length === 0) return { ok: false, reason: 'missing_options' };
    const labels = new Set<string>();
    const options: PendingQuestionItem['options'] = [];
    for (const option of question.options) {
      if (!option || typeof option !== 'object') return { ok: false, reason: 'invalid_options' };
      const label = typeof option.label === 'string' ? option.label : '';
      if (label.trim().length === 0) return { ok: false, reason: 'invalid_options' };
      if (labels.has(label)) return { ok: false, reason: 'duplicate_option_label' };
      labels.add(label);
      if (option.description !== undefined && typeof option.description !== 'string') return { ok: false, reason: 'invalid_options' };
      options.push({
        label,
        ...(typeof option.description === 'string' && option.description.length > 0 ? { description: option.description } : {}),
      });
    }
    const header = typeof question.header === 'string' && question.header.length > 0 ? question.header : undefined;
    questions.push({
      id,
      question: question.question,
      ...(header !== undefined ? { header } : {}),
      options,
      allowCustom: question.isOther === true,
    });
  }
  return { ok: true, questions };
}

/** Full visible question text (header/question/options), built only from already-admitted questions. */
function codexQuestionVisibleText(questions: readonly PendingQuestionItem[]): string {
  const lines: string[] = ['Codex 提问：'];
  questions.forEach((q, i) => {
    const header = q.header ? '[' + q.header + '] ' : '';
    lines.push((i + 1) + '. ' + header + q.question);
    if (q.options?.length) {
      lines.push('   选项: ' + q.options.map(o => o.label + (o.description ? ' — ' + o.description : '')).join(' | '));
    }
  });
  return lines.join('\n');
}

/**
 * Convert one attention request from an admitted Codex question. The summary is a short preview of
 * the first visible question; evidenceText keeps the complete visible questions/options/header for
 * Judge/Prepare. Never includes answers, secret questions or unknown raw payload fields.
 */
export function codexQuestionAttentionRequest(
  event: CodexUserInputRequestEvent,
  questions: readonly PendingQuestionItem[],
  nowMs: number = Date.now(),
): AttentionRequest {
  const id = codexQuestionRequestId(event);
  const first = cleanText(questions[0]?.question);
  const summaryBase = 'Codex 提问：' + first + (questions.length > 1 ? '（共 ' + questions.length + ' 题）' : '');
  return {
    id,
    source: 'codex',
    summary: summaryBase.slice(0, 400),
    evidenceText: codexQuestionVisibleText(questions),
    class: 'decide',
    priority: 2,
    kind: 'decision',
    receivedAt: new Date(nowMs).toISOString(),
    evidenceRefs: [id],
    provenance: 'agent_request',
    noMerge: true,
    sourceRef: {
      questionRequestId: event.businessId,
      codexQuestionMethod: event.method,
      threadId: event.threadId,
      turnId: event.turnId,
      itemId: event.itemId,
      isBlocking: event.isBlocking,
      ...(event.autoResolutionMs !== undefined ? { autoResolutionMs: event.autoResolutionMs } : {}),
      questionCount: questions.length,
      questions,
    },
  };
}

/**
 * Map a validated Hozo answer batch to Codex's { questionId: { answers: [value] } } shape. Every
 * question must be answered exactly once; single-select only (custom text only when isOther=true),
 * and selected labels must be offered options. Returns null for any mismatch (nothing is written).
 */
export function codexUserInputAnswers(
  questions: readonly CodexUserInputQuestion[],
  answers: readonly DshQuestionAnswer[],
): CodexUserInputAnswers | null {
  if (!Array.isArray(answers)) return null;
  const byId = new Map<string, DshQuestionAnswer>();
  for (const answer of answers) {
    if (!answer || typeof answer.id !== 'string' || byId.has(answer.id)) return null;
    byId.set(answer.id, answer);
  }
  if (byId.size !== questions.length) return null;
  const out = Object.create(null) as CodexUserInputAnswers;
  for (const question of questions) {
    const answer = byId.get(question.id);
    if (!answer) return null;
    const selected = Array.isArray(answer.selected) ? answer.selected : [];
    if (selected.some(value => typeof value !== 'string') || selected.length > 1) return null;
    const custom = typeof answer.custom === 'string' ? answer.custom.trim() : '';
    if (custom && question.isOther !== true) return null;
    if (custom && selected.length > 0) return null;
    const labels = question.options.map(option => option.label);
    if (!custom && selected.length === 1 && !labels.includes(selected[0])) return null;
    const value = custom || selected[0] || '';
    if (!value) return null;
    out[question.id] = { answers: [value] };
  }
  return out;
}

/** Content-free choice signal only (counts + whether the first option was not taken); never answer text. */
export function codexQuestionChoice(questions: readonly PendingQuestionItem[], answers: readonly DshQuestionAnswer[]): ResolutionChoice {
  let customCount = 0;
  let choiceDiffered = false;
  for (const answer of answers) {
    const custom = typeof answer.custom === 'string' ? answer.custom.trim() : '';
    if (custom) { customCount += 1; choiceDiffered = true; continue; }
    const question = questions.find(q => q.id === answer.id);
    const first = question?.options?.[0]?.label;
    const selected = Array.isArray(answer.selected) ? answer.selected : [];
    if (first === undefined) continue;
    if (selected.length !== 1 || selected[0] !== first) choiceDiffered = true;
  }
  return { questionCount: questions.length, customCount, choiceDiffered };
}

export interface CodexQuestionIngestOutcome { kind: string }

export interface CodexQuestionBridgeOptions {
  broker: DshApprovalBroker;
  ledgerPath: string;
  isEnabled: () => boolean;
  isReady: () => boolean;
  isExcluded?: (event: CodexUserInputRequestEvent) => boolean;
  /** Daemon ingest path (judge/readiness/held/abandon rules stay in the daemon). */
  ingest: (request: AttentionRequest, options: { shouldAbandon: () => boolean }) => Promise<CodexQuestionIngestOutcome>;
  /** Write the answers map on the live app-server connection. Throws when no longer pending. */
  respond: (event: CodexUserInputRequestEvent, answers: CodexUserInputAnswers) => Promise<void>;
  nowMs?: () => number;
  outcomeTtlMs?: number;
  onDiagnostic?: (message: string) => void;
}

type EntryState = 'claiming' | 'pending' | 'submitting' | 'submitted' | 'settled';

interface CodexQuestionEntry {
  requestId: string;
  event: CodexUserInputRequestEvent;
  questions: PendingQuestionItem[];
  rpcKey: string;
  turnKey: string;
  resolutionId: string;
  lease: ReturnType<DshApprovalBroker['openQuestion']>;
  state: EntryState;
  claimed: boolean;
  sourceCleared: boolean;
  sourceClearedDetail?: string;
  detached?: CodexQuestionDetachReason;
  resolvedDuringSubmit?: boolean;
  turnCompletion?: CodexTurnCompletedEvent;
  choice?: ResolutionChoice;
  submittedAt?: number;
  runPromise?: Promise<void>;
}

/**
 * Event-driven Codex structured-question bridge. It never auto-answers, auto-cancels or times out a
 * pending question: only an explicit user answer batch from the broker is written to the same
 * JSON-RPC id. Codex emits no item/completed for item/tool/requestUserInput, so a successful write is
 * recorded only as `submitted`; serverRequest/resolved (or turn end / connection loss / TTL / restart)
 * settles it as an honest unconfirmed terminal record — never success and never answer adoption.
 */
export class CodexQuestionBridge {
  private readonly entries = new Map<string, CodexQuestionEntry>();
  private readonly byRpc = new Map<string, CodexQuestionEntry>();
  private readonly byTurn = new Map<string, Set<CodexQuestionEntry>>();
  private readonly settledIds = new Set<string>();
  private readonly options: CodexQuestionBridgeOptions;
  private disposed = false;

  constructor(options: CodexQuestionBridgeOptions) {
    this.options = options;
  }

  private now(): number { return this.options.nowMs ? this.options.nowMs() : Date.now(); }

  handleEvent(event: CodexNormalizedEvent): void {
    if (this.disposed) return;
    try {
      if (event.type === 'userInputRequest') { this.handleUserInputRequest(event); return; }
      if (event.type === 'serverRequestResolved') { this.handleResolved(event); return; }
      if (event.type === 'turnCompleted') { this.handleTurnCompleted(event); return; }
    } catch (error) {
      this.options.onDiagnostic?.('codex question event failed: ' + (error instanceof Error ? error.message : String(error)));
    }
  }

  private handleUserInputRequest(event: CodexUserInputRequestEvent): void {
    if (event.method !== CODEX_USER_INPUT_METHOD) return;
    if (!this.options.isEnabled() || !this.options.isReady()) return;
    if (this.options.isExcluded?.(event)) return;
    const admitted = codexQuestionAdmission(event);
    if (!admitted.ok) {
      // Fail closed: unclaimed requests (secret, malformed, option-less, ...) stay with the source/native UI.
      this.options.onDiagnostic?.('codex question left with the source: ' + admitted.reason);
      return;
    }
    const request = codexQuestionAttentionRequest(event, admitted.questions, this.now());
    if (this.entries.has(request.id) || this.settledIds.has(request.id)) return;
    if (this.ledgerHasRequest(request.id)) { this.rememberSettled(request.id); return; }
    const lease = this.options.broker.openQuestion(request.id, admitted.questions, CODEX_QUESTION_CAPABILITY);
    if (!lease) return;
    const entry: CodexQuestionEntry = {
      requestId: request.id,
      event,
      questions: admitted.questions,
      rpcKey: rpcEntryKey(event.threadId, event.jsonRpcId),
      turnKey: turnKey(event.threadId, event.turnId),
      resolutionId: 'res_' + randomUUID(),
      lease,
      state: 'claiming',
      claimed: false,
      sourceCleared: false,
    };
    this.entries.set(entry.requestId, entry);
    this.byRpc.set(entry.rpcKey, entry);
    addToSetMap(this.byTurn, entry.turnKey, entry);
    entry.runPromise = this.runEntry(entry, request).catch((error) => {
      this.options.onDiagnostic?.('codex question handling failed: ' + (error instanceof Error ? error.message : String(error)));
      this.finishEntry(entry);
    });
  }

  private handleResolved(event: Extract<CodexNormalizedEvent, { type: 'serverRequestResolved' }>): void {
    const entry = this.byRpc.get(rpcEntryKey(event.threadId, event.requestId));
    if (!entry) return;
    if (entry.state === 'submitting') { entry.resolvedDuringSubmit = true; return; }
    if (entry.state === 'submitted') { this.settleUnconfirmed(entry, 'source-cleared'); return; }
    if (entry.state === 'settled') return;
    entry.sourceCleared = true;
    entry.sourceClearedDetail = 'Codex serverRequest/resolved cleared this request before Hozo submitted an answer (another client may have answered first).';
    this.cancelLease(entry);
  }

  private handleTurnCompleted(event: CodexTurnCompletedEvent): void {
    const set = this.byTurn.get(turnKey(event.threadId, event.turnId));
    if (!set) return;
    for (const entry of [...set]) {
      if (entry.state === 'submitted') {
        this.settleUnconfirmed(entry, 'turn-ended', event);
      } else if (entry.state === 'submitting') {
        entry.turnCompletion = event;
      } else if (entry.state === 'claiming' || entry.state === 'pending') {
        entry.sourceCleared = true;
        entry.sourceClearedDetail = 'Codex turn/completed status=' + safeStatus(event.status) + ' ended the turn before Hozo submitted an answer (another client may have answered first).';
        this.cancelLease(entry);
      }
    }
  }

  private async runEntry(entry: CodexQuestionEntry, request: AttentionRequest): Promise<void> {
    let earlyKind: 'abandoned' | 'not_managed' | 'held' | 'unavailable' | undefined;
    let ingestError: Error | undefined;
    const ingestPromise = Promise.resolve().then(() => this.options.ingest(request, {
      shouldAbandon: () => entry.sourceCleared || entry.detached !== undefined || earlyKind !== undefined,
    })).then((result) => {
      if (result.kind === 'abandoned') { earlyKind = 'abandoned'; this.cancelLease(entry); return; }
      if (result.kind === 'not_managed') { earlyKind = 'not_managed'; this.cancelLease(entry); return; }
      if (result.kind === 'held' || result.kind === 'archived') { earlyKind = 'held'; this.cancelLease(entry); return; }
      if (result.kind !== 'ingested') { earlyKind = 'unavailable'; this.cancelLease(entry); return; }
      entry.claimed = true;
      if (entry.state === 'claiming') entry.state = 'pending';
    }).catch((error) => {
      ingestError = error instanceof Error ? error : new Error(String(error));
      this.cancelLease(entry);
    });
    const lease = entry.lease;
    if (!lease) return;
    const decision = await lease.promise;
    const answered = decision.outcome === 'answered' && Array.isArray(decision.answers);

    if (!answered) {
      await ingestPromise;
      if (!earlyKind && !ingestError && (entry.claimed || this.ledgerHasRequest(entry.requestId))) {
        if (entry.detached) {
          this.recordReturned(entry, CODEX_QUESTION_OUTCOMES.CONNECTION_LOST, detachDetail(entry.detached) + ' before Hozo submitted an answer.', 'Codex connection/source ended before Hozo submitted an answer');
        } else {
          this.recordReturned(entry, CODEX_QUESTION_OUTCOMES.QUESTION_CLEARED,
            entry.sourceClearedDetail ?? 'Codex source request was cleared before Hozo submitted an answer.',
            'Codex source request was cleared before Hozo submitted an answer; another client may have answered first');
        }
      }
      this.finishEntry(entry);
      return;
    }

    if (earlyKind || ingestError) {
      if (ingestError) {
        this.recordReturned(entry, CODEX_QUESTION_OUTCOMES.ANSWER_NOT_SUBMITTED,
          'Hozo did not write an answer because ingesting the Codex question request failed.',
          'Codex answer not submitted: ingest failed');
      }
      this.finishEntry(entry);
      return;
    }

    await ingestPromise;
    if (earlyKind || ingestError) {
      if (ingestError) {
        this.recordReturned(entry, CODEX_QUESTION_OUTCOMES.ANSWER_NOT_SUBMITTED,
          'Hozo did not write an answer because ingesting the Codex question request failed.',
          'Codex answer not submitted: ingest failed');
      }
      this.finishEntry(entry);
      return;
    }
    if (entry.detached) {
      this.recordReturned(entry, CODEX_QUESTION_OUTCOMES.CONNECTION_LOST, detachDetail(entry.detached) + ' before Hozo submitted its answer.', 'Codex connection/source ended before Hozo submitted its answer');
      this.finishEntry(entry);
      return;
    }
    if (entry.sourceCleared) {
      this.recordReturned(entry, CODEX_QUESTION_OUTCOMES.ANSWER_NOT_SUBMITTED,
        'Hozo answer was not written because the Codex source request was already cleared (another client may have answered first).',
        'Codex source request was already resolved or answered by another client before Hozo submitted its answer');
      this.finishEntry(entry);
      return;
    }

    const answersMap = codexUserInputAnswers(entry.event.questions, decision.answers!);
    if (!answersMap) {
      this.recordReturned(entry, CODEX_QUESTION_OUTCOMES.ANSWER_NOT_SUBMITTED,
        'Hozo answer batch was not written because it did not match this Codex question request.',
        'invalid Codex answer batch');
      this.finishEntry(entry);
      return;
    }
    entry.state = 'submitting';
    entry.choice = codexQuestionChoice(entry.questions, decision.answers!);
    try {
      await this.options.respond(entry.event, answersMap);
    } catch (error) {
      const code = error instanceof CodexAppServerError ? error.code : '';
      const notPending = code === 'SERVER_REQUEST_NOT_PENDING' || code === 'SERVER_REQUEST_MISMATCH';
      if (notPending || entry.sourceCleared) {
        this.recordReturned(entry, CODEX_QUESTION_OUTCOMES.ANSWER_NOT_SUBMITTED,
          'Hozo answer was not written: the Codex server request was already resolved or answered by another client.',
          'Codex source request was already resolved or answered by another client before Hozo submitted its answer');
      } else {
        this.recordReturned(entry, CODEX_QUESTION_OUTCOMES.CONNECTION_LOST,
          'Hozo answer was not written: Codex app-server connection closed or the write failed' + (code ? ' (' + code + ')' : '') + '.',
          'Codex answer not submitted: ' + (code || 'write failed'));
      }
      this.finishEntry(entry);
      return;
    }

    entry.state = 'submitted';
    entry.submittedAt = this.now();
    entry.lease = null;
    this.appendResolution(entry, this.resolutionRecord(entry, {
      status: 'submitted', verb: 'answer', at: new Date(entry.submittedAt).toISOString(),
      ...(entry.choice ? { choice: entry.choice } : {}),
    }));
    if (entry.resolvedDuringSubmit) { this.settleUnconfirmed(entry, 'source-cleared'); return; }
    if (entry.turnCompletion) { this.settleUnconfirmed(entry, 'turn-ended', entry.turnCompletion); return; }
    if (entry.detached) { this.settleUnconfirmed(entry, 'detached'); return; }
  }

  private settleUnconfirmed(entry: CodexQuestionEntry, kind: 'source-cleared' | 'turn-ended' | 'detached' | 'ttl', turn?: CodexTurnCompletedEvent): void {
    if (entry.state !== 'submitted' && entry.state !== 'submitting') { this.finishEntry(entry); return; }
    if (!entry.choice) { this.finishEntry(entry); return; }
    let detail: string;
    if (kind === 'source-cleared') {
      detail = 'Codex serverRequest/resolved cleared the pending request after Hozo submitted answers; the answers were submitted, but adoption is unconfirmed (Codex emits no item/completed for item/tool/requestUserInput).';
    } else if (kind === 'turn-ended' && turn) {
      detail = 'Codex turn/completed status=' + safeStatus(turn.status) + ' arrived after Hozo submitted answers without serverRequest/resolved; adoption of the answers is unconfirmed.';
    } else if (kind === 'detached') {
      detail = (entry.detached ? detachDetail(entry.detached) : 'The Codex app-server connection ended') + ' after Hozo submitted answers; adoption of the answers is unconfirmed.';
    } else {
      detail = 'Codex serverRequest/resolved was not observed within Hozo\'s outcome window after Hozo submitted answers; adoption of the answers is unconfirmed.';
    }
    const at = new Date(this.now()).toISOString();
    this.appendResolution(entry, this.resolutionRecord(entry, {
      status: 'timeout', verb: 'answer',
      receipt: { at, source: 'codex', outcome: CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED, detail },
      error: 'Codex answer adoption unconfirmed',
      ...(entry.choice ? { choice: entry.choice } : {}),
    }));
    this.finishEntry(entry);
  }

  private recordReturned(entry: CodexQuestionEntry, outcome: string, detail: string, error: string): void {
    const at = new Date(this.now()).toISOString();
    this.appendResolution(entry, this.resolutionRecord(entry, {
      status: 'returned_to_source',
      receipt: { at, source: 'codex', outcome, detail },
      error,
    }));
  }

  private resolutionRecord(entry: CodexQuestionEntry, opts: {
    status: ResolutionRecord['status'];
    verb?: string;
    at?: string;
    receipt?: ResolutionRecord['receipt'];
    error?: string;
    choice?: ResolutionChoice;
  }): ResolutionRecord {
    const nowIso = new Date(this.now()).toISOString();
    const at = opts.at ?? nowIso;
    const settledAt = opts.status === 'submitted' ? undefined : nowIso;
    return {
      id: entry.resolutionId,
      requestId: entry.requestId,
      ...(opts.verb ? { verb: opts.verb, by: 'user' as const } : {}),
      capability: CODEX_QUESTION_CAPABILITY,
      status: opts.status,
      attempt: 1,
      idempotencyKey: resolutionIdempotencyKey(entry.requestId, opts.verb ?? opts.status),
      at,
      ...(settledAt ? { settledAt } : {}),
      ...(opts.receipt ? { receipt: opts.receipt } : {}),
      ...(opts.error ? { error: opts.error } : {}),
      ...(opts.choice ? { choice: opts.choice } : {}),
    };
  }

  private appendResolution(entry: CodexQuestionEntry, record: ResolutionRecord): void {
    try {
      new Ledger(this.options.ledgerPath).append({ kind: 'resolution', at: record.at, resolution: record });
    } catch (error) {
      this.options.onDiagnostic?.('codex question resolution append failed: ' + (error instanceof Error ? error.message : String(error)));
    }
  }

  private ledgerHasRequest(requestId: string): boolean {
    try {
      const events = new Ledger(this.options.ledgerPath).all();
      return events.some((event) =>
        (event.kind === 'request_received' && event.request.id === requestId)
        || (event.kind === 'resolution' && event.resolution.requestId === requestId));
    } catch {
      return false;
    }
  }

  private cancelLease(entry: CodexQuestionEntry): void {
    const lease = entry.lease;
    if (!lease) return;
    try { lease.cancel(); } catch { /* the lease is already settled */ }
  }

  private finishEntry(entry: CodexQuestionEntry): void {
    this.cancelLease(entry);
    entry.state = 'settled';
    entry.lease = null;
    this.rememberSettled(entry.requestId);
    this.entries.delete(entry.requestId);
    if (this.byRpc.get(entry.rpcKey) === entry) this.byRpc.delete(entry.rpcKey);
    removeFromSetMap(this.byTurn, entry.turnKey, entry);
  }

  private rememberSettled(requestId: string): void {
    if (this.settledIds.has(requestId)) return;
    this.settledIds.add(requestId);
    while (this.settledIds.size > 1024) {
      const first = this.settledIds.values().next().value as string | undefined;
      if (first === undefined) break;
      this.settledIds.delete(first);
    }
  }

  /** Active submitted resolutions whose source resolution/turn outcome is still awaited (skipped by the 30 s sweep). */
  activeResolutionIds(): string[] {
    const ids: string[] = [];
    for (const entry of this.entries.values()) if (entry.state === 'submitted') ids.push(entry.resolutionId);
    return ids;
  }

  /** All in-process request ids (undecided and submitted) that restart recovery must not touch. */
  activeRequestIds(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * Restart recovery: (1) a submitted codex.question resolution with no live in-process entry can never
   * be confirmed by this process; persist the same terminal unconfirmed receipt used on source clear /
   * connection loss / TTL. (2) A non-terminal codex.question request left by a previous process has no
   * live broker lease or connection; record it as returned_to_source (connection lost, no answer
   * submitted). Both close the card and unblock archive and are independent of source-enabled/attached.
   */
  recoverFromLedger(nowMs: number = this.now()): number {
    const ledger = new Ledger(this.options.ledgerPath);
    let events;
    try { events = ledger.all(); } catch { return 0; }
    const activeResolutions = new Set(this.activeResolutionIds());
    const activeRequests = new Set(this.activeRequestIds());
    const latestResolutions = new Map<string, ResolutionRecord>();
    const latestByRequest = new Map<string, ResolutionRecord>();
    const questionRequests = new Set<string>();
    for (const event of events) {
      if (event.kind === 'resolution') {
        latestResolutions.set(event.resolution.id, event.resolution);
        latestByRequest.set(event.resolution.requestId, event.resolution);
      } else if (event.kind === 'request_received' && event.request.id.startsWith('codex:question:')) {
        questionRequests.add(event.request.id);
      }
    }
    let count = 0;
    const handledRequests = new Set<string>();
    for (const [id, current] of latestResolutions) {
      if (current.capability !== CODEX_QUESTION_CAPABILITY || current.status !== 'submitted' || activeResolutions.has(id)) continue;
      const at = new Date(nowMs).toISOString();
      const record: ResolutionRecord = {
        ...current,
        status: 'timeout',
        settledAt: at,
        receipt: {
          at,
          source: 'codex',
          outcome: CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED,
          detail: 'The Hozo daemon restarted (or was not attached) while this Codex question awaited serverRequest/resolved; the answers were submitted but adoption is unconfirmed.',
        },
        error: 'Codex answer adoption unconfirmed after daemon restart/reattach',
      };
      try {
        ledger.append({ kind: 'resolution', at, resolution: record });
        count += 1;
        handledRequests.add(current.requestId);
      } catch { /* best effort; the generic sweep is the durable fallback */ }
    }
    for (const requestId of questionRequests) {
      if (activeRequests.has(requestId) || handledRequests.has(requestId)) continue;
      const latest = latestByRequest.get(requestId);
      if (latest && (latest.status === 'succeeded' || isCodexTerminalResolution(latest))) continue;
      if (latest?.status === 'submitted') continue;
      const at = new Date(nowMs).toISOString();
      const record: ResolutionRecord = {
        id: 'res_' + randomUUID(),
        requestId,
        capability: CODEX_QUESTION_CAPABILITY,
        status: 'returned_to_source',
        attempt: 1,
        idempotencyKey: resolutionIdempotencyKey(requestId, 'returned_to_source'),
        at,
        settledAt: at,
        receipt: {
          at,
          source: 'codex',
          outcome: CODEX_QUESTION_OUTCOMES.CONNECTION_LOST,
          detail: 'The Hozo daemon restarted or was not attached while this Codex question was pending; Hozo could not observe or answer the old server request on a new connection, so the request stays with the Codex source/native UI.',
        },
        error: 'Codex question ended before Hozo submitted an answer',
      };
      try {
        ledger.append({ kind: 'resolution', at, resolution: record });
        count += 1;
      } catch { /* best effort */ }
    }
    return count;
  }

  /** Explicit outcome TTL: submitted answers without serverRequest/resolved become unconfirmed (never success). */
  pruneExpired(nowMs: number = this.now()): number {
    const ttl = this.options.outcomeTtlMs ?? CODEX_QUESTION_OUTCOME_TTL_MS;
    let count = 0;
    for (const entry of [...this.entries.values()]) {
      if (entry.state !== 'submitted' || entry.submittedAt === undefined) continue;
      if (nowMs - entry.submittedAt < ttl) continue;
      this.settleUnconfirmed(entry, 'ttl');
      count += 1;
    }
    return count;
  }

  /**
   * Connection loss / source disable / daemon close: cancel every undecided lease (no answer is sent),
   * settle submitted-but-unresolved questions as unconfirmed, and clear all maps.
   */
  detach(reason: CodexQuestionDetachReason): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.state === 'submitted') {
        entry.detached = reason;
        this.settleUnconfirmed(entry, 'detached');
      } else if (entry.state === 'submitting') {
        entry.detached = reason;
      } else {
        entry.detached = reason;
        this.cancelLease(entry);
      }
    }
  }

  /** Detach and give the in-flight handlers a bounded chance to persist their honest resolutions. */
  async shutdown(): Promise<void> {
    this.detach('daemon-close');
    const runs = [...this.entries.values()]
      .map((entry) => entry.runPromise)
      .filter((promise): promise is Promise<void> => promise !== undefined);
    if (runs.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled(runs),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 1000); timer.unref?.(); }),
      ]);
      if (timer) clearTimeout(timer);
    }
    this.disposed = true;
  }

  pendingRequestIds(): string[] { return [...this.entries.keys()]; }
}

function addToSetMap(map: Map<string, Set<CodexQuestionEntry>>, key: string, entry: CodexQuestionEntry): void {
  let set = map.get(key);
  if (!set) { set = new Set(); map.set(key, set); }
  set.add(entry);
}
function removeFromSetMap(map: Map<string, Set<CodexQuestionEntry>>, key: string, entry: CodexQuestionEntry): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(entry);
  if (set.size === 0) map.delete(key);
}
