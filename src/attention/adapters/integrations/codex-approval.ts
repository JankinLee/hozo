import { createHash, randomUUID } from 'node:crypto';
import type { AttentionRequest, ResolutionRecord } from '../../core/types.js';
import {
  CODEX_APPROVAL_CAPABILITY,
  CODEX_APPROVAL_OUTCOMES,
  type CodexApprovalOutcome,
} from '../../core/codex-approval-outcomes.js';
import type { DshApprovalBroker, DshApprovalDecision } from '../approval-bridge.js';
import { Ledger } from '../../infrastructure/ledger.js';
import { resolutionIdempotencyKey } from '../../core/source-action-contract.js';
import {
  CODEX_COMMAND_APPROVAL_METHOD,
  CODEX_FILE_CHANGE_APPROVAL_METHOD,
  CodexAppServerError,
  type CodexApprovalRequestEvent,
  type CodexItemCompletedEvent,
  type CodexJsonRpcId,
  type CodexNormalizedEvent,
  type CodexSafeApprovalDecision,
  type CodexTurnCompletedEvent,
} from './codex-app-server.js';

/** How long a submitted Codex approval waits for item/completed before its outcome is marked unconfirmed. */
export const CODEX_APPROVAL_OUTCOME_TTL_MS = 60 * 60_000;

export { CODEX_APPROVAL_CAPABILITY, CODEX_APPROVAL_OUTCOMES };

export type CodexApprovalDetachReason = 'connection-lost' | 'source-disabled' | 'daemon-close';

export function codexApprovalDecisionForVerb(verb: string): CodexSafeApprovalDecision | undefined {
  if (verb === 'allow_once') return 'accept';
  if (verb === 'reject') return 'decline';
  return undefined;
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function truncatePreview(text: string, max = 400): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + '…';
}

/**
 * User-visible, bounded preview only. Full commands and diffs never leave the in-memory event;
 * the preview is truncated to 400 characters and no full copy is kept in summary/evidence/ledger.
 */
export function codexApprovalPreview(event: CodexApprovalRequestEvent): string {
  const reason = cleanText(event.facts.reason);
  let text: string;
  if (event.method === CODEX_COMMAND_APPROVAL_METHOD) {
    const command = cleanText(event.facts.command);
    const kind = cleanText(event.approvalKind);
    text = 'Codex 请求批准执行命令';
    if (command) text += '：' + command;
    else if (kind) text += '（' + kind + '）';
  } else {
    const changes = Array.isArray(event.facts.fileChanges) ? event.facts.fileChanges : [];
    const paths = changes.map((change) => cleanText(change.path)).filter((path) => path.length > 0);
    text = 'Codex 请求批准文件变更';
    if (paths.length > 0) {
      text += '：' + paths.slice(0, 3).join('、');
      if (paths.length > 3) text += ' 等 ' + paths.length + ' 个文件';
    }
  }
  if (reason) text += ' — ' + reason;
  return truncatePreview(text, 400);
}

/** Stable Hozo request id derived from the adapter's local business key (never a protocol id). */
export function codexApprovalRequestId(event: Pick<CodexApprovalRequestEvent, 'businessKey' | 'businessId'>): string {
  const basis = typeof event.businessKey === 'string' && event.businessKey.length > 0 ? event.businessKey : event.businessId;
  return 'codex:approval:' + createHash('sha256').update(basis).digest('hex').slice(0, 32);
}

export function codexApprovalAttentionRequest(event: CodexApprovalRequestEvent, nowMs: number = Date.now()): AttentionRequest {
  const id = codexApprovalRequestId(event);
  const approvalId = event.approvalId ?? event.approvalKind ?? '';
  return {
    id,
    source: 'codex',
    summary: codexApprovalPreview(event),
    class: 'decide',
    priority: 2,
    kind: 'decision',
    receivedAt: new Date(nowMs).toISOString(),
    evidenceRefs: [id],
    provenance: 'agent_request',
    noMerge: true,
    sourceRef: {
      approvalRequestId: event.businessId,
      codexApprovalId: event.businessId,
      codexApprovalMethod: event.method,
      threadId: event.threadId,
      turnId: event.turnId,
      itemId: event.itemId,
      approvalId,
      safeDecisions: [...event.safeDecisions],
      ...(event.approvalKind ? { approvalKind: event.approvalKind } : {}),
    },
  };
}

function rpcEntryKey(threadId: string, id: CodexJsonRpcId): string {
  return threadId + '\u0000' + (typeof id === 'number' ? 'n:' : 's:') + String(id);
}
function itemKey(threadId: string, turnId: string, itemId: string): string {
  return threadId + '\u0000' + turnId + '\u0000' + itemId;
}
function turnKey(threadId: string, turnId: string): string {
  return threadId + '\u0000' + turnId;
}
function safeStatus(status: unknown): string {
  if (typeof status !== 'string' || status.length === 0) return 'missing';
  return /^[A-Za-z0-9_-]{1,40}$/.test(status) ? status : 'unknown';
}
function detachDetail(reason: CodexApprovalDetachReason): string {
  if (reason === 'source-disabled') return 'The Codex source was disabled or detached';
  if (reason === 'daemon-close') return 'The Hozo daemon closed its Codex attachment';
  return 'The Codex app-server connection closed';
}

export interface CodexApprovalIngestOutcome { kind: string }

export interface CodexApprovalBridgeOptions {
  broker: DshApprovalBroker;
  ledgerPath: string;
  isEnabled: () => boolean;
  isReady: () => boolean;
  isExcluded?: (event: CodexApprovalRequestEvent) => boolean;
  /** Daemon ingest path (judge/readiness/held/abandon rules stay in the daemon). */
  ingest: (request: AttentionRequest, options: { shouldAbandon: () => boolean }) => Promise<CodexApprovalIngestOutcome>;
  /** Write accept/decline on the live app-server connection. Throws when no longer pending. */
  respond: (event: CodexApprovalRequestEvent, decision: CodexSafeApprovalDecision) => Promise<void>;
  nowMs?: () => number;
  outcomeTtlMs?: number;
  onDiagnostic?: (message: string) => void;
}

type EntryState = 'claiming' | 'pending' | 'submitting' | 'submitted' | 'settled';
interface CodexApprovalEntry {
  requestId: string;
  event: CodexApprovalRequestEvent;
  rpcKey: string;
  itemKey: string;
  turnKey: string;
  resolutionId: string;
  lease: ReturnType<DshApprovalBroker['open']>;
  state: EntryState;
  claimed: boolean;
  sourceCleared: boolean;
  sourceClearedDetail?: string;
  detached?: CodexApprovalDetachReason;
  decision?: { verb: 'allow_once' | 'reject'; codexDecision: CodexSafeApprovalDecision };
  itemCompletion?: CodexItemCompletedEvent;
  turnCompletion?: CodexTurnCompletedEvent;
  submittedAt?: number;
  runPromise?: Promise<void>;
}

/**
 * Event-driven Codex approval bridge. It never auto-approves, auto-declines, auto-answers or
 * times out a pending decision: only an explicit user allow_once/reject writes accept/decline.
 * A serverRequest/resolved only clears the pending request; item/completed with the source status
 * is required before any success receipt is recorded.
 */
export class CodexApprovalBridge {
  private readonly entries = new Map<string, CodexApprovalEntry>();
  private readonly byRpc = new Map<string, CodexApprovalEntry>();
  private readonly byItem = new Map<string, Set<CodexApprovalEntry>>();
  private readonly byTurn = new Map<string, Set<CodexApprovalEntry>>();
  private readonly settledIds = new Set<string>();
  private readonly options: CodexApprovalBridgeOptions;
  private disposed = false;

  constructor(options: CodexApprovalBridgeOptions) {
    this.options = options;
  }

  private now(): number { return this.options.nowMs ? this.options.nowMs() : Date.now(); }

  handleEvent(event: CodexNormalizedEvent): void {
    if (this.disposed) return;
    try {
      if (event.type === 'approvalRequest') { this.handleApprovalRequest(event); return; }
      if (event.type === 'serverRequestResolved') { this.handleResolved(event); return; }
      if (event.type === 'itemCompleted') { this.handleItemCompleted(event); return; }
      if (event.type === 'turnCompleted') { this.handleTurnCompleted(event); return; }
    } catch (error) {
      this.options.onDiagnostic?.('codex approval event failed: ' + (error instanceof Error ? error.message : String(error)));
    }
  }

  private handleApprovalRequest(event: CodexApprovalRequestEvent): void {
    if (event.method !== CODEX_COMMAND_APPROVAL_METHOD && event.method !== CODEX_FILE_CHANGE_APPROVAL_METHOD) return;
    if (!this.options.isEnabled() || !this.options.isReady()) return;
    if (this.options.isExcluded?.(event)) return;
    const request = codexApprovalAttentionRequest(event, this.now());
    if (this.entries.has(request.id) || this.settledIds.has(request.id)) return;
    if (this.ledgerHasRequest(request.id)) { this.rememberSettled(request.id); return; }
    const lease = this.options.broker.open(request.id, CODEX_APPROVAL_CAPABILITY);
    if (!lease) return;
    const entry: CodexApprovalEntry = {
      requestId: request.id,
      event,
      rpcKey: rpcEntryKey(event.threadId, event.jsonRpcId),
      itemKey: itemKey(event.threadId, event.turnId, event.itemId),
      turnKey: turnKey(event.threadId, event.turnId),
      resolutionId: 'res_' + randomUUID(),
      lease,
      state: 'claiming',
      claimed: false,
      sourceCleared: false,
    };
    this.entries.set(entry.requestId, entry);
    this.byRpc.set(entry.rpcKey, entry);
    addToSetMap(this.byItem, entry.itemKey, entry);
    addToSetMap(this.byTurn, entry.turnKey, entry);
    entry.runPromise = this.runEntry(entry, request).catch((error) => {
      this.options.onDiagnostic?.('codex approval handling failed: ' + (error instanceof Error ? error.message : String(error)));
      this.finishEntry(entry);
    });
  }

  private handleResolved(event: Extract<CodexNormalizedEvent, { type: 'serverRequestResolved' }>): void {
    const entry = this.byRpc.get(rpcEntryKey(event.threadId, event.requestId));
    if (!entry) return;
    // A resolved seen while Hozo's write is in flight is settled by the write result; a resolved
    // after a submitted write never proves success and waits for item/completed.
    if (entry.state === 'submitting' || entry.state === 'submitted' || entry.state === 'settled') return;
    entry.sourceCleared = true;
    entry.sourceClearedDetail = 'Codex serverRequest/resolved cleared this request before Hozo submitted a decision (another client may have answered first).';
    this.cancelLease(entry);
  }

  private handleItemCompleted(event: CodexItemCompletedEvent): void {
    const set = this.byItem.get(itemKey(event.threadId, event.turnId, event.itemId));
    if (!set) return;
    for (const entry of [...set]) {
      if (entry.state === 'submitted') {
        this.settleItem(entry, event);
      } else if (entry.state === 'submitting') {
        entry.itemCompletion = event;
      } else if (entry.state === 'claiming' || entry.state === 'pending') {
        entry.sourceCleared = true;
        entry.sourceClearedDetail = 'Codex item/completed status=' + safeStatus(event.status) + ' arrived before Hozo submitted a decision (another client may have answered first).';
        this.cancelLease(entry);
      }
    }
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
        entry.sourceClearedDetail = 'Codex turn/completed status=' + safeStatus(event.status) + ' ended the turn before Hozo submitted a decision (another client may have answered first).';
        this.cancelLease(entry);
      }
    }
  }

  private async runEntry(entry: CodexApprovalEntry, request: AttentionRequest): Promise<void> {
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
    const decision: DshApprovalDecision = await lease.promise;

    if (!decision.verb) {
      await ingestPromise;
      if (!earlyKind && !ingestError && (entry.claimed || this.ledgerHasRequest(entry.requestId))) {
        if (entry.detached) {
          this.recordReturned(entry, CODEX_APPROVAL_OUTCOMES.CONNECTION_LOST, detachDetail(entry.detached) + ' before Hozo submitted a decision.', 'Codex connection/source ended before Hozo submitted a decision');
        } else {
          this.recordReturned(entry, CODEX_APPROVAL_OUTCOMES.REQUEST_CLEARED,
            entry.sourceClearedDetail ?? 'Codex source request was cleared before Hozo submitted a decision.',
            'Codex source request was cleared before Hozo submitted a decision; another client may have answered first');
        }
      }
      this.finishEntry(entry);
      return;
    }

    if (earlyKind || ingestError) {
      if (ingestError) {
        this.appendResolution(entry, this.resolutionRecord(entry, {
          status: 'failed', verb: decision.verb,
          error: 'ingest failed before Codex decision delivery: ' + ingestError.message,
        }));
      }
      this.finishEntry(entry);
      return;
    }

    await ingestPromise;
    if (earlyKind || ingestError) {
      if (ingestError) {
        this.appendResolution(entry, this.resolutionRecord(entry, {
          status: 'failed', verb: decision.verb,
          error: 'ingest failed before Codex decision delivery: ' + (ingestError as unknown as Error).message,
        }));
      }
      this.finishEntry(entry);
      return;
    }
    if (entry.detached) {
      this.recordReturned(entry, CODEX_APPROVAL_OUTCOMES.CONNECTION_LOST, detachDetail(entry.detached) + ' before Hozo submitted its decision.', 'Codex connection/source ended before Hozo submitted its decision');
      this.finishEntry(entry);
      return;
    }
    if (entry.sourceCleared) {
      this.recordReturned(entry, CODEX_APPROVAL_OUTCOMES.DECISION_NOT_SUBMITTED,
        entry.sourceClearedDetail ?? 'Codex source request was cleared before Hozo submitted its decision.',
        'Codex source request was cleared before Hozo submitted its decision; Hozo did not write an accept/decline result');
      this.finishEntry(entry);
      return;
    }

    const verb = decision.verb;
    const codexDecision: CodexSafeApprovalDecision = verb === 'allow_once' ? 'accept' : 'decline';
    entry.state = 'submitting';
    entry.decision = { verb, codexDecision };
    try {
      await this.options.respond(entry.event, codexDecision);
    } catch (error) {
      const code = error instanceof CodexAppServerError ? error.code : '';
      const notPending = code === 'SERVER_REQUEST_NOT_PENDING' || code === 'SERVER_REQUEST_MISMATCH';
      if (notPending || entry.sourceCleared) {
        this.recordReturned(entry, CODEX_APPROVAL_OUTCOMES.DECISION_NOT_SUBMITTED,
          'Hozo decision was not written: the Codex server request was already resolved or answered by another client.',
          'Codex source request was already resolved or answered by another client before Hozo submitted');
      } else {
        this.recordReturned(entry, CODEX_APPROVAL_OUTCOMES.CONNECTION_LOST,
          'Hozo decision was not written: Codex app-server connection closed or the write failed' + (code ? ' (' + code + ')' : '') + '.',
          'Codex decision not submitted: ' + (code || 'write failed'));
      }
      this.finishEntry(entry);
      return;
    }

    entry.state = 'submitted';
    entry.submittedAt = this.now();
    entry.lease = null;
    this.appendResolution(entry, this.resolutionRecord(entry, {
      status: 'submitted', verb, at: new Date(entry.submittedAt).toISOString(),
    }));
    this.byRpc.delete(entry.rpcKey);
    if (entry.itemCompletion) { this.settleItem(entry, entry.itemCompletion); return; }
    if (entry.turnCompletion) { this.settleUnconfirmed(entry, 'turn-ended', entry.turnCompletion); return; }
    if (entry.detached) { this.settleUnconfirmed(entry, 'detached'); return; }
  }

  private settleItem(entry: CodexApprovalEntry, item: CodexItemCompletedEvent): void {
    const decision = entry.decision;
    if (!decision) { this.finishEntry(entry); return; }
    const status = typeof item.status === 'string' ? item.status : '';
    const safe = safeStatus(status);
    let resolutionStatus: ResolutionRecord['status'];
    let outcome: CodexApprovalOutcome;
    let detail: string;
    let error: string | undefined;
    if (decision.codexDecision === 'accept') {
      if (status === 'completed') {
        resolutionStatus = 'succeeded';
        outcome = CODEX_APPROVAL_OUTCOMES.APPROVED_ITEM_COMPLETED;
        detail = 'Codex reported item/completed status=completed for the approved item; the source executed the approved command/change. This does not prove task completion or delivery.';
      } else if (status === 'declined') {
        resolutionStatus = 'failed';
        outcome = CODEX_APPROVAL_OUTCOMES.ITEM_DECLINED_AFTER_ACCEPT;
        detail = 'Codex reported item/completed status=declined after Hozo submitted accept; another client may have answered first. Hozo did not record success.';
        error = 'Codex item status declined conflicts with Hozo submitted accept; another client may have answered first';
      } else if (status === 'failed') {
        resolutionStatus = 'failed';
        outcome = CODEX_APPROVAL_OUTCOMES.ITEM_FAILED;
        detail = 'Codex reported item/completed status=failed for the approved item; not success.';
        error = 'Codex item reported failed';
      } else {
        resolutionStatus = 'failed';
        outcome = CODEX_APPROVAL_OUTCOMES.ITEM_STATUS_OTHER;
        detail = 'Codex reported item/completed status=' + safe + ' for the approved item; outcome is not success.';
        error = 'Codex item reported an unrecognized or missing status: ' + safe;
      }
    } else {
      if (status === 'declined') {
        resolutionStatus = 'succeeded';
        outcome = CODEX_APPROVAL_OUTCOMES.DECLINED_ITEM_DECLINED;
        detail = 'Codex reported item/completed status=declined after Hozo submitted decline; the source declined the action. This does not prove task completion or delivery.';
      } else if (status === 'completed') {
        resolutionStatus = 'failed';
        outcome = CODEX_APPROVAL_OUTCOMES.ITEM_COMPLETED_AFTER_DECLINE;
        detail = 'Codex reported item/completed status=completed after Hozo submitted decline; another client may have answered first. Hozo did not record success.';
        error = 'Codex item status completed conflicts with Hozo submitted decline; another client may have answered first';
      } else if (status === 'failed') {
        resolutionStatus = 'failed';
        outcome = CODEX_APPROVAL_OUTCOMES.ITEM_FAILED;
        detail = 'Codex reported item/completed status=failed after Hozo submitted decline; not success.';
        error = 'Codex item reported failed';
      } else {
        resolutionStatus = 'failed';
        outcome = CODEX_APPROVAL_OUTCOMES.ITEM_STATUS_OTHER;
        detail = 'Codex reported item/completed status=' + safe + ' after Hozo submitted decline; outcome is not success.';
        error = 'Codex item reported an unrecognized or missing status: ' + safe;
      }
    }
    const at = new Date(this.now()).toISOString();
    this.appendResolution(entry, this.resolutionRecord(entry, {
      status: resolutionStatus, verb: decision.verb,
      receipt: { at, source: 'codex', outcome, detail },
      ...(error ? { error } : {}),
    }));
    this.finishEntry(entry);
  }

  private settleUnconfirmed(entry: CodexApprovalEntry, kind: 'turn-ended' | 'detached' | 'ttl', turn?: CodexTurnCompletedEvent): void {
    const decision = entry.decision;
    if (!decision) { this.finishEntry(entry); return; }
    let detail: string;
    if (kind === 'turn-ended' && turn) {
      detail = 'Codex turn/completed status=' + safeStatus(turn.status) + ' arrived without item/completed for this approval; outcome unconfirmed.';
    } else if (kind === 'detached') {
      detail = (entry.detached ? detachDetail(entry.detached) : 'The Codex app-server connection ended') + ' before item/completed; outcome unconfirmed.';
    } else {
      detail = 'Codex item/completed was not observed within the Hozo outcome window; outcome unconfirmed.';
    }
    const at = new Date(this.now()).toISOString();
    this.appendResolution(entry, this.resolutionRecord(entry, {
      status: 'timeout', verb: decision.verb,
      receipt: { at, source: 'codex', outcome: CODEX_APPROVAL_OUTCOMES.OUTCOME_UNCONFIRMED, detail },
      error: 'Codex item outcome unconfirmed',
    }));
    this.finishEntry(entry);
  }

  private recordReturned(entry: CodexApprovalEntry, outcome: CodexApprovalOutcome, detail: string, error: string): void {
    const at = new Date(this.now()).toISOString();
    this.appendResolution(entry, this.resolutionRecord(entry, {
      status: 'returned_to_source',
      receipt: { at, source: 'codex', outcome, detail },
      error,
    }));
  }

  private resolutionRecord(entry: CodexApprovalEntry, opts: {
    status: ResolutionRecord['status'];
    verb?: string;
    at?: string;
    receipt?: ResolutionRecord['receipt'];
    error?: string;
  }): ResolutionRecord {
    const nowIso = new Date(this.now()).toISOString();
    const at = opts.at ?? nowIso;
    const settledAt = opts.status === 'submitted' ? undefined : nowIso;
    return {
      id: entry.resolutionId,
      requestId: entry.requestId,
      ...(opts.verb ? { verb: opts.verb, by: 'user' as const } : {}),
      capability: CODEX_APPROVAL_CAPABILITY,
      status: opts.status,
      attempt: 1,
      idempotencyKey: resolutionIdempotencyKey(entry.requestId, opts.verb ?? opts.status),
      at,
      ...(settledAt ? { settledAt } : {}),
      ...(opts.receipt ? { receipt: opts.receipt } : {}),
      ...(opts.error ? { error: opts.error } : {}),
    };
  }

  private appendResolution(entry: CodexApprovalEntry, record: ResolutionRecord): void {
    try {
      new Ledger(this.options.ledgerPath).append({ kind: 'resolution', at: record.at, resolution: record });
    } catch (error) {
      this.options.onDiagnostic?.('codex approval resolution append failed: ' + (error instanceof Error ? error.message : String(error)));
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

  private cancelLease(entry: CodexApprovalEntry): void {
    const lease = entry.lease;
    if (!lease) return;
    try { lease.cancel(); } catch { /* the lease is already settled */ }
  }

  private finishEntry(entry: CodexApprovalEntry): void {
    this.cancelLease(entry);
    entry.state = 'settled';
    entry.lease = null;
    this.rememberSettled(entry.requestId);
    this.entries.delete(entry.requestId);
    if (this.byRpc.get(entry.rpcKey) === entry) this.byRpc.delete(entry.rpcKey);
    removeFromSetMap(this.byItem, entry.itemKey, entry);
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

  /** Active submitted resolutions whose item outcome is still awaited (skipped by the 30 s sweep). */
  activeResolutionIds(): string[] {
    const ids: string[] = [];
    for (const entry of this.entries.values()) if (entry.state === 'submitted') ids.push(entry.resolutionId);
    return ids;
  }

  /**
   * Restart recovery: a submitted codex.approval resolution with no live in-process entry can never
   * be confirmed by this process. Persist the same terminal unconfirmed receipt used on
   * connection loss/TTL so the card closes and archive is unblocked; never marks success/approval.
   * Independent of source-enabled/attachment state (works even when the Codex source is disabled).
   */
  recoverSubmittedFromLedger(nowMs: number = this.now()): number {
    const active = new Set(this.activeResolutionIds());
    const latest = new Map<string, ResolutionRecord>();
    try {
      for (const event of new Ledger(this.options.ledgerPath).all()) {
        if (event.kind === 'resolution' && event.resolution.capability === CODEX_APPROVAL_CAPABILITY) {
          latest.set(event.resolution.id, event.resolution);
        }
      }
    } catch {
      return 0;
    }
    let count = 0;
    for (const [id, current] of latest) {
      if (current.status !== 'submitted' || active.has(id)) continue;
      const at = new Date(nowMs).toISOString();
      const record: ResolutionRecord = {
        ...current,
        status: 'timeout',
        settledAt: at,
        receipt: {
          at,
          source: 'codex',
          outcome: CODEX_APPROVAL_OUTCOMES.OUTCOME_UNCONFIRMED,
          detail: 'The Hozo daemon restarted (or was not attached) while this Codex approval awaited item/completed; the source item outcome is unconfirmed, not approved or successful.',
        },
        error: 'Codex item outcome unconfirmed after daemon restart/reattach',
      };
      try {
        new Ledger(this.options.ledgerPath).append({ kind: 'resolution', at, resolution: record });
        count += 1;
      } catch {
        /* best effort; the generic sweep is the durable fallback */
      }
    }
    return count;
  }

  /** Explicit outcome TTL: submitted approvals without item/completed become unconfirmed (never success). */
  pruneExpired(nowMs: number = this.now()): number {
    const ttl = this.options.outcomeTtlMs ?? CODEX_APPROVAL_OUTCOME_TTL_MS;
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
   * Connection loss / source disable / daemon close: cancel every undecided lease (no decision is
   * sent), settle submitted-but-unobserved approvals as unconfirmed, and clear all maps.
   */
  detach(reason: CodexApprovalDetachReason): void {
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

function addToSetMap(map: Map<string, Set<CodexApprovalEntry>>, key: string, entry: CodexApprovalEntry): void {
  let set = map.get(key);
  if (!set) { set = new Set(); map.set(key, set); }
  set.add(entry);
}
function removeFromSetMap(map: Map<string, Set<CodexApprovalEntry>>, key: string, entry: CodexApprovalEntry): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(entry);
  if (set.size === 0) map.delete(key);
}
