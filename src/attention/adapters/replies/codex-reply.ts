import { randomUUID } from 'node:crypto';
import type { Ledger } from '../../infrastructure/ledger.js';
import type { AttentionRequest, CodexReplyRecord, LedgerEvent } from '../../core/types.js';

/** G1: maximum accepted Hozo→Codex turn input length (characters, after trim). */
export const CODEX_REPLY_MAX_CHARS = 4000;
/** A submitting record that never received a turnId: the request may have reached the host; unconfirmed. */
export const CODEX_REPLY_SUBMIT_TIMEOUT_MS = 120_000;
/** A running reply whose turn never reported turn/completed: unconfirmed, never success. */
export const CODEX_REPLY_TURN_TIMEOUT_MS = 30 * 60_000;

/**
 * Failures that are proven to happen before any Codex turn could start. Retrying one of these is an
 * explicit user action with the SAME replyId and text. Anything after turn/start (timeout, connection
 * loss, invalid response, merged input) is NOT in this set and can never be retried automatically or
 * through the same replyId.
 */
export const CODEX_REPLY_RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'not_attached',
  'source_disabled',
  'thread_active',
  'thread_unavailable',
  'thread_resume_failed',
  'thread_system_error',
  'thread_status_unknown',
  'thread_map_mismatch',
  'turn_start_rejected',
]);

export interface StartCodexReplyResult {
  ok: boolean;
  /** HTTP status the route should use on failure. */
  status?: number;
  /** Stable safe error code (never raw host text or paths). */
  code?: string;
  error?: string;
  reply?: CodexReplyRecord;
  idempotent?: boolean;
  /** True when a previous safe pre-send failure was explicitly reset to submitting. */
  retry?: boolean;
  replyId?: string;
}

export interface CodexReplyThreadResolution {
  ok: boolean;
  threadId?: string;
  code?: string;
  error?: string;
}

/** Latest snapshot per replyId (ledger event order; later events win). */
export function latestCodexRepliesById(events: LedgerEvent[]): Map<string, CodexReplyRecord> {
  const out = new Map<string, CodexReplyRecord>();
  for (const e of events) if (e.kind === 'codex_reply') out.set(e.reply.replyId, e.reply);
  return out;
}

/** Latest reply for an attention request (ledger event order; used for the card state and double-click). */
export function latestCodexReplyByItem(events: LedgerEvent[]): Map<string, CodexReplyRecord> {
  const out = new Map<string, CodexReplyRecord>();
  for (const e of events) if (e.kind === 'codex_reply') out.set(e.reply.itemId, e.reply);
  return out;
}

export function isCodexReplyActive(record: CodexReplyRecord | undefined): boolean {
  return !!record && (record.state === 'submitting' || record.state === 'running');
}

export function isRetryableCodexReply(record: CodexReplyRecord | undefined): boolean {
  return !!record && record.state === 'failed' && typeof record.errorCode === 'string' && CODEX_REPLY_RETRYABLE_ERROR_CODES.has(record.errorCode);
}

/**
 * Reply eligibility: only a real Codex transcript turn-end item (task_complete / turn_aborted).
 * Approval and structured-question cards (agent requests) and arbitrary hand-authored requests are
 * never reply targets. Legacy transcript records without the explicit origin marker keep working
 * through their stable card id shape.
 */
export function isCodexReplyableRequest(request: AttentionRequest | undefined): boolean {
  if (!request || request.source !== 'codex') return false;
  const ref = request.sourceRef;
  if (!ref || typeof ref.sessionId !== 'string' || ref.sessionId.length === 0) return false;
  if (ref.approvalRequestId !== undefined || ref.codexApprovalId !== undefined || ref.codexApprovalMethod !== undefined) return false;
  if (ref.questionRequestId !== undefined || ref.codexQuestionMethod !== undefined) return false;
  if (ref.origin === 'transcript-turn-end') return true;
  // Legacy transcript records: stable card id `codex:<sessionId>:<turnId>:<complete|aborted>`.
  // The session segment must match the item's own sourceRef.sessionId.
  const prefix = 'codex:' + ref.sessionId + ':';
  if (!request.id.startsWith(prefix)) return false;
  return /^.+:(complete|aborted)$/.test(request.id.slice(prefix.length));
}

/** Derived display view; time-based timeout is shown even before the next sweep persists it. */
export function codexReplyView(record: CodexReplyRecord, nowMs: number = Date.now()): CodexReplyRecord {
  if (!isCodexReplyActive(record)) return record;
  const t = Date.parse(record.updatedAt);
  if (!Number.isFinite(t)) return record;
  if (record.state === 'submitting' && nowMs - t > CODEX_REPLY_SUBMIT_TIMEOUT_MS) {
    return { ...record, state: 'unconfirmed', errorCode: 'timeout', error: 'Codex reply was not confirmed before timeout' };
  }
  if (record.state === 'running' && nowMs - t > CODEX_REPLY_TURN_TIMEOUT_MS) {
    return { ...record, state: 'unconfirmed', errorCode: 'timeout', error: 'Codex turn did not report completion before timeout' };
  }
  return record;
}

/** Persist timeout transitions for stale submitting/running records; never touches terminal records. */
export function sweepCodexReplyTimeouts(ledger: Ledger, nowMs: number = Date.now()): number {
  const at = new Date(nowMs).toISOString();
  const latest = latestCodexRepliesById(ledger.all());
  let changed = 0;
  for (const cur of latest.values()) {
    if (!isCodexReplyActive(cur)) continue;
    const t = Date.parse(cur.updatedAt);
    if (!Number.isFinite(t)) continue;
    if (cur.state === 'submitting' && nowMs - t > CODEX_REPLY_SUBMIT_TIMEOUT_MS) {
      ledger.append({ kind: 'codex_reply', at, reply: {
        ...cur, state: 'unconfirmed', updatedAt: at, finishedAt: at,
        errorCode: 'timeout', error: 'Codex reply was not confirmed before timeout',
      } });
      changed += 1;
    } else if (cur.state === 'running' && nowMs - t > CODEX_REPLY_TURN_TIMEOUT_MS) {
      ledger.append({ kind: 'codex_reply', at, reply: {
        ...cur, state: 'unconfirmed', updatedAt: at, finishedAt: at,
        errorCode: 'timeout', error: 'Codex turn did not report completion before timeout',
      } });
      changed += 1;
    }
  }
  return changed;
}

export type CodexReplyDetachReason = 'connection_lost' | 'source_disabled' | 'daemon_shutdown' | 'daemon_restart';

function detachMessage(reason: CodexReplyDetachReason): string {
  if (reason === 'source_disabled') return 'The Codex source was disabled while the reply was in flight; delivery is unconfirmed';
  if (reason === 'daemon_shutdown') return 'Hozo stopped while the Codex reply was in flight; delivery is unconfirmed';
  if (reason === 'daemon_restart') return 'Hozo restarted while the Codex reply was in flight; delivery is unconfirmed';
  return 'The Codex app-server connection closed while the reply was in flight; delivery is unconfirmed';
}

/** Explicit detach (connection loss, source disabled, daemon shutdown): active replies are unconfirmed. */
export function failActiveCodexReplies(ledger: Ledger, reason: CodexReplyDetachReason, now: Date = new Date()): number {
  const at = now.toISOString();
  const latest = latestCodexRepliesById(ledger.all());
  let changed = 0;
  for (const cur of latest.values()) {
    if (!isCodexReplyActive(cur)) continue;
    ledger.append({ kind: 'codex_reply', at, reply: {
      ...cur, state: 'unconfirmed', updatedAt: at, finishedAt: at,
      errorCode: reason, error: detachMessage(reason),
    } });
    changed += 1;
  }
  return changed;
}

/**
 * On daemon start, any submitting/running Codex reply from the previous process is unconfirmed: the
 * turn/start request may have reached the app-server and the turn may still be running. Never resume it.
 */
export function reconcileCodexRepliesOnRestart(ledger: Ledger, now: Date = new Date()): number {
  return failActiveCodexReplies(ledger, 'daemon_restart', now);
}

/** Safe HTTP status for a reply-operation error code (never leak host internals). */
export function codexReplyErrorStatus(code: string | undefined): number | undefined {
  switch (code) {
    case 'not_attached': return 503;
    case 'unavailable': return 503;
    case 'source_disabled': return 409;
    case 'thread_active': return 409;
    case 'thread_map_unavailable':
    case 'thread_map_mismatch': return 409;
    case 'thread_status_unknown': return 409;
    case 'thread_unavailable':
    case 'thread_resume_failed':
    case 'thread_system_error':
    case 'turn_start_rejected': return 502;
    case 'item_not_found':
    case 'reply_not_found': return 404;
    case 'invalid_target':
    case 'session_mismatch':
    case 'text_required':
    case 'text_too_long':
    case 'invalid_request': return 400;
    case 'reply_conflict':
    case 'item_in_progress':
    case 'item_already_replied':
    case 'reply_not_retryable':
    case 'reply_unconfirmed': return 409;
    default: return undefined;
  }
}

/**
 * Create (or replay / safely retry) a Codex reply for a transcript turn-end item.
 * - one reply per item; one active reply per thread
 * - same text while active/succeeded replays the existing record and never sends again
 * - explicit same-replyId retry is allowed ONLY for failures proven to happen before any turn started
 * - unconfirmed and post-turn/start failures are never retried automatically or via replyId
 */
export function requestCodexReply(
  ledger: Ledger,
  input: { itemId?: unknown; sessionId?: unknown; text?: unknown; replyId?: unknown },
  now: Date = new Date(),
  options: { resolveThreadId?: (request: AttentionRequest, sessionId: string) => CodexReplyThreadResolution } = {},
): StartCodexReplyResult {
  const itemId = typeof input.itemId === 'string' ? input.itemId.trim() : '';
  if (!itemId) return { ok: false, status: 400, code: 'invalid_request', error: 'requestId required' };
  if (input.sessionId !== undefined && typeof input.sessionId !== 'string') return { ok: false, status: 400, code: 'invalid_request', error: 'invalid sessionId' };
  if (input.replyId !== undefined && (typeof input.replyId !== 'string' || input.replyId.length === 0)) return { ok: false, status: 400, code: 'invalid_request', error: 'invalid replyId' };
  if (typeof input.text !== 'string') return { ok: false, status: 400, code: 'text_required', error: 'text required' };
  const text = input.text.trim();
  if (!text) return { ok: false, status: 400, code: 'text_required', error: 'text required' };
  if (Array.from(text).length > CODEX_REPLY_MAX_CHARS) {
    return { ok: false, status: 400, code: 'text_too_long', error: 'text too long (max ' + CODEX_REPLY_MAX_CHARS + ' characters)' };
  }

  sweepCodexReplyTimeouts(ledger, now.getTime());
  const events = ledger.all();
  let request: AttentionRequest | undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e.kind === 'request_received' && e.request.id === itemId) { request = e.request; break; }
  }
  if (!request) return { ok: false, status: 404, code: 'item_not_found', error: 'item not found' };
  if (!isCodexReplyableRequest(request)) return { ok: false, status: 400, code: 'invalid_target', error: 'item is not a replyable Codex transcript turn-end' };
  const ref = request.sourceRef ?? {};
  const sessionId = String(ref.sessionId);
  if (input.sessionId !== undefined && input.sessionId !== sessionId) return { ok: false, status: 400, code: 'session_mismatch', error: 'sessionId does not match the item' };

  // Thread mapping: prefer the verified rollout thread id; otherwise ask the live attacher for a
  // unique id+session match. Never guess and never fall back to "the only loaded thread".
  let threadId = typeof ref.threadId === 'string' && ref.threadId.length > 0 ? ref.threadId : '';
  if (!threadId) {
    if (!options.resolveThreadId) {
      return { ok: false, status: 409, code: 'thread_map_unavailable', error: 'this Codex card has no thread mapping; Hozo cannot identify its app-server thread' };
    }
    const resolved = options.resolveThreadId(request, sessionId);
    if (!resolved.ok || typeof resolved.threadId !== 'string' || resolved.threadId.length === 0) {
      return { ok: false, status: 409, code: resolved.code ?? 'thread_map_unavailable', error: resolved.error ?? 'this Codex card cannot be mapped to a unique app-server thread' };
    }
    threadId = resolved.threadId;
  }

  const byId = latestCodexRepliesById(events);

  if (input.replyId !== undefined) {
    const cur = byId.get(input.replyId as string);
    if (!cur) return { ok: false, status: 404, code: 'reply_not_found', error: 'unknown replyId' };
    if (cur.itemId !== itemId || cur.sessionId !== sessionId || cur.threadId !== threadId || cur.text !== text) {
      return { ok: false, status: 409, code: 'reply_conflict', error: 'replyId is bound to different text/session/thread/item' };
    }
    if (cur.state === 'submitting' || cur.state === 'running' || cur.state === 'succeeded') {
      return { ok: true, reply: cur, idempotent: true };
    }
    if (isRetryableCodexReply(cur)) {
      const otherActive = [...byId.values()].find(r => r.replyId !== cur.replyId && r.threadId === threadId && isCodexReplyActive(r));
      if (otherActive) {
        return { ok: false, status: 409, code: 'thread_active', error: 'a reply is already in progress for this Codex thread', replyId: otherActive.replyId };
      }
      const at = now.toISOString();
      const next: CodexReplyRecord = { replyId: cur.replyId, itemId, threadId, sessionId, text, state: 'submitting', at: cur.at, updatedAt: at };
      ledger.append({ kind: 'codex_reply', at, reply: next });
      return { ok: true, reply: next, idempotent: false, retry: true };
    }
    if (cur.state === 'unconfirmed') {
      return { ok: false, status: 409, code: 'reply_unconfirmed', error: 'previous Codex reply is unconfirmed; inspect the Codex thread or the new transcript card instead of resending', replyId: cur.replyId };
    }
    return { ok: false, status: 409, code: 'reply_not_retryable', error: 'previous Codex reply is not retryable (' + cur.state + (cur.errorCode ? ' / ' + cur.errorCode : '') + ')', replyId: cur.replyId };
  }

  const latestForItem = latestCodexReplyByItem(events).get(itemId);
  if (latestForItem) {
    const same = latestForItem.text === text && latestForItem.sessionId === sessionId && latestForItem.threadId === threadId;
    if (same && (isCodexReplyActive(latestForItem) || latestForItem.state === 'succeeded')) {
      return { ok: true, reply: latestForItem, idempotent: true };
    }
    if (isCodexReplyActive(latestForItem)) return { ok: false, status: 409, code: 'item_in_progress', error: 'a reply is already in progress for this item', replyId: latestForItem.replyId };
    if (latestForItem.state === 'failed' && isRetryableCodexReply(latestForItem)) {
      return { ok: false, status: 409, code: 'reply_not_retryable', error: 'the previous attempt did not send; retry with the same replyId', replyId: latestForItem.replyId };
    }
    return { ok: false, status: 409, code: 'item_already_replied', error: 'this item already has a reply; one reply per transcript turn-end item', replyId: latestForItem.replyId };
  }

  const activeSameThread = [...byId.values()].find(r => r.threadId === threadId && isCodexReplyActive(r));
  if (activeSameThread) {
    return { ok: false, status: 409, code: 'thread_active', error: 'a reply is already in progress for this Codex thread', replyId: activeSameThread.replyId };
  }

  const replyId = randomUUID();
  const at = now.toISOString();
  const record: CodexReplyRecord = { replyId, itemId, threadId, sessionId, text, state: 'submitting', at, updatedAt: at };
  ledger.append({ kind: 'codex_reply', at, reply: record });
  return { ok: true, reply: record, idempotent: false };
}

/** Append-only: submitting → failed before any turn was sent (explicit user retry with same replyId is safe). */
export function markCodexReplyBeforeSendFailed(ledger: Ledger, replyId: string, errorCode: string, error: string, now: Date = new Date()): CodexReplyRecord | undefined {
  const cur = latestCodexRepliesById(ledger.all()).get(replyId);
  if (!cur || cur.state !== 'submitting') return undefined;
  const at = now.toISOString();
  const next: CodexReplyRecord = { ...cur, state: 'failed', updatedAt: at, finishedAt: at, errorCode: errorCode.slice(0, 100), error: error.slice(0, 500) };
  ledger.append({ kind: 'codex_reply', at, reply: next });
  return next;
}

/** Append-only: submitting → running (turn/start returned a turnId). */
export function markCodexReplyRunning(ledger: Ledger, replyId: string, turnId: string, now: Date = new Date()): CodexReplyRecord | undefined {
  const cur = latestCodexRepliesById(ledger.all()).get(replyId);
  if (!cur || cur.state !== 'submitting' || typeof turnId !== 'string' || turnId.length === 0) return undefined;
  const at = now.toISOString();
  const next: CodexReplyRecord = { ...cur, state: 'running', turnId, startedAt: at, updatedAt: at };
  ledger.append({ kind: 'codex_reply', at, reply: next });
  return next;
}

/** Append-only: submitting/running → unconfirmed (connection loss, invalid response, merged input, timeout sweep). */
export function markCodexReplyUnconfirmed(ledger: Ledger, replyId: string, errorCode: string, error: string, now: Date = new Date()): CodexReplyRecord | undefined {
  const cur = latestCodexRepliesById(ledger.all()).get(replyId);
  if (!cur || !isCodexReplyActive(cur)) return undefined;
  const at = now.toISOString();
  const next: CodexReplyRecord = { ...cur, state: 'unconfirmed', updatedAt: at, finishedAt: at, errorCode: errorCode.slice(0, 100), error: error.slice(0, 500) };
  ledger.append({ kind: 'codex_reply', at, reply: next });
  return next;
}

/** Append the terminal outcome exactly once (only submitting/running records can transition). */
export function finishCodexReply(
  ledger: Ledger,
  replyId: string,
  outcome: { state: 'succeeded' | 'failed' | 'unconfirmed'; turnStatus?: string; errorCode?: string; error?: string },
  now: Date = new Date(),
): CodexReplyRecord | undefined {
  const cur = latestCodexRepliesById(ledger.all()).get(replyId);
  if (!cur || !isCodexReplyActive(cur)) return undefined;
  const at = now.toISOString();
  const next: CodexReplyRecord = { ...cur, state: outcome.state, updatedAt: at, finishedAt: at };
  if (outcome.turnStatus !== undefined) next.turnStatus = outcome.turnStatus.slice(0, 40);
  if (outcome.state === 'succeeded') {
    next.completedAt = at;
    delete next.errorCode;
    delete next.error;
  } else {
    if (outcome.errorCode !== undefined) next.errorCode = outcome.errorCode.slice(0, 100);
    if (outcome.error !== undefined) next.error = outcome.error.slice(0, 500);
  }
  ledger.append({ kind: 'codex_reply', at, reply: next });
  return next;
}

function safeTurnStatus(status: unknown): string {
  return typeof status === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(status) ? status : 'unknown';
}

/**
 * Correlate a real turn/completed event by threadId+turnId with a running reply.
 * Only status "completed" succeeds, and that means only "the turn ended", never delivery/verification.
 * "failed"/"interrupted" fail the reply; any other status stays unconfirmed. Mismatches are ignored.
 */
export function applyCodexReplyTurnCompleted(
  ledger: Ledger,
  event: { threadId: string; turnId: string; status: string },
  now: Date = new Date(),
): CodexReplyRecord | undefined {
  if (!event || typeof event.threadId !== 'string' || typeof event.turnId !== 'string') return undefined;
  const at = now.toISOString();
  const latest = latestCodexRepliesById(ledger.all());
  let cur: CodexReplyRecord | undefined;
  for (const record of latest.values()) {
    if (record.state === 'running' && record.threadId === event.threadId && record.turnId === event.turnId) { cur = record; break; }
  }
  if (!cur) return undefined;
  const status = safeTurnStatus(event.status);
  if (status === 'completed') {
    const next: CodexReplyRecord = { ...cur, state: 'succeeded', turnStatus: status, updatedAt: at, finishedAt: at, completedAt: at };
    delete next.errorCode;
    delete next.error;
    ledger.append({ kind: 'codex_reply', at, reply: next });
    return next;
  }
  if (status === 'failed' || status === 'interrupted') {
    const next: CodexReplyRecord = {
      ...cur, state: 'failed', turnStatus: status, updatedAt: at, finishedAt: at,
      errorCode: status === 'failed' ? 'turn_failed' : 'turn_interrupted',
      error: status === 'failed' ? 'Codex turn failed' : 'Codex turn was interrupted',
    };
    ledger.append({ kind: 'codex_reply', at, reply: next });
    return next;
  }
  const next: CodexReplyRecord = {
    ...cur, state: 'unconfirmed', turnStatus: status, updatedAt: at, finishedAt: at,
    errorCode: 'turn_status_unknown', error: 'Codex turn ended with an unknown status',
  };
  ledger.append({ kind: 'codex_reply', at, reply: next });
  return next;
}

export interface CodexReplyTurnCompletedFact { threadId: string; turnId: string; status: string }

/** Find the running reply a turn/completed belongs to, without changing state (for race re-check). */
export function findRunningCodexReplyForTurn(ledger: Ledger, threadId: string, turnId: string): CodexReplyRecord | undefined {
  for (const record of latestCodexRepliesById(ledger.all()).values()) {
    if (record.state === 'running' && record.threadId === threadId && record.turnId === turnId) return record;
  }
  return undefined;
}
