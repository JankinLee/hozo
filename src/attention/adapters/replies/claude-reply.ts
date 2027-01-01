import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Ledger } from '../../infrastructure/ledger.js';
import type { AttentionRequest, ClaudeReplyRecord, LedgerEvent } from '../../core/types.js';

/** R16: maximum accepted Hozo→Claude CLI reply text length (characters, after trim). */
export const CLAUDE_REPLY_MAX_CHARS = 4000;
/** Spawned reply whose CLI output does not reach a terminal result in time: unconfirmed, never auto-retried. */
export const CLAUDE_REPLY_TIMEOUT_MS = 30 * 60_000;
/** Timeout for the read-only "claude agents --json" live-session preflight. */
export const CLAUDE_REPLY_LIVE_CHECK_TIMEOUT_MS = 5_000;
/** Diagnostic final-text excerpt stored on the record (the Stop hook carries the full user-facing text). */
export const CLAUDE_REPLY_RESULT_SUMMARY_MAX_CHARS = 1000;
/**
 * Failures that happened before any prompt could be delivered to Claude. Retrying one of these is
 * explicit (same replyId) and safe. Anything after spawn, any timeout, or any EOF without a result
 * is NOT in this set and can never be retried automatically or via the same replyId.
 */
export const CLAUDE_REPLY_RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'session_active',
  'live_check_failed',
  'claude_unavailable',
  'claude_version_unsupported',
  'spawn_failed',
  'cwd_missing',
]);
const CLAUDE_REPLY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StartClaudeReplyResult {
  ok: boolean;
  /** HTTP status the route should use on failure. */
  status?: number;
  error?: string;
  reply?: ClaudeReplyRecord;
  idempotent?: boolean;
  /** True when a previous safe pre-spawn failure was explicitly reset to submitting. */
  retry?: boolean;
  replyId?: string;
}

export interface ClaudeReplyFinish {
  state: 'succeeded' | 'failed' | 'unconfirmed';
  exitCode?: number | null;
  resultSubtype?: string;
  isError?: boolean;
  resultSummary?: string;
  permissionDenials?: number;
  actualSessionId?: string;
  initSessionId?: string;
  resultSessionId?: string;
  errorCode?: string;
  error?: string;
}

export function isUuidString(value: unknown): value is string {
  return typeof value === 'string' && CLAUDE_REPLY_UUID.test(value);
}

/** Latest snapshot per replyId (ledger event order; later events win). */
export function latestClaudeRepliesById(events: LedgerEvent[]): Map<string, ClaudeReplyRecord> {
  const out = new Map<string, ClaudeReplyRecord>();
  for (const e of events) if (e.kind === 'claude_reply') out.set(e.reply.replyId, e.reply);
  return out;
}

/** Latest reply for an attention request (ledger event order; used for the card state and double-click). */
export function latestClaudeReplyByItem(events: LedgerEvent[]): Map<string, ClaudeReplyRecord> {
  const out = new Map<string, ClaudeReplyRecord>();
  for (const e of events) if (e.kind === 'claude_reply') out.set(e.reply.itemId, e.reply);
  return out;
}

export function isClaudeReplyActive(record: ClaudeReplyRecord | undefined): boolean {
  return !!record && (record.state === 'submitting' || record.state === 'running');
}

export function isRetryableClaudeReply(record: ClaudeReplyRecord | undefined): boolean {
  return !!record && record.state === 'failed' && typeof record.errorCode === 'string' && CLAUDE_REPLY_RETRYABLE_ERROR_CODES.has(record.errorCode);
}

/**
 * R16 reply eligibility: only a main-agent Claude Stop item (hook or transcript end_turn), with a
 * canonical UUID session and an absolute cwd. SubagentStop (session_id is the parent!), permissions,
 * notifications, failures, interrupts and arbitrary hook types are NOT reply targets.
 */
export function isClaudeReplyableRequest(request: AttentionRequest | undefined): boolean {
  if (!request || request.source !== 'claude') return false;
  const ref = request.sourceRef;
  if (!ref || !isUuidString(ref.sessionId)) return false;
  if (typeof ref.cwd !== 'string' || !ref.cwd || !isAbsolute(ref.cwd)) return false;
  if (ref.hookEventName === 'Stop') return true;
  if (typeof ref.hookEventName === 'string' && ref.hookEventName.length > 0) return false;
  return ref.origin === 'transcript-end-turn';
}

/** Derived display view; time-based timeout is shown even before the next sweep persists it. */
export function claudeReplyView(record: ClaudeReplyRecord, nowMs: number = Date.now()): ClaudeReplyRecord {
  if (!isClaudeReplyActive(record)) return record;
  const t = Date.parse(record.updatedAt);
  if (Number.isFinite(t) && nowMs - t > CLAUDE_REPLY_TIMEOUT_MS) {
    return { ...record, state: 'unconfirmed', errorCode: 'timeout', error: 'Claude reply was not confirmed before timeout' };
  }
  return record;
}

/** Persist timeout transitions for stale submitting/running records; never touches terminal records. */
export function sweepClaudeReplyTimeouts(ledger: Ledger, nowMs: number = Date.now()): number {
  const at = new Date(nowMs).toISOString();
  const latest = latestClaudeRepliesById(ledger.all());
  let changed = 0;
  for (const cur of latest.values()) {
    if (!isClaudeReplyActive(cur)) continue;
    const t = Date.parse(cur.updatedAt);
    if (!Number.isFinite(t) || nowMs - t <= CLAUDE_REPLY_TIMEOUT_MS) continue;
    ledger.append({ kind: 'claude_reply', at, reply: {
      ...cur, state: 'unconfirmed', updatedAt: at, finishedAt: at,
      errorCode: 'timeout', error: 'Claude reply was not confirmed before timeout',
    } });
    changed += 1;
  }
  return changed;
}

/**
 * On daemon start, any submitting/running Claude reply from the previous process is unconfirmed:
 * its child may have sent the prompt and may still be running. Never auto-resume it.
 */
export function reconcileClaudeRepliesOnRestart(ledger: Ledger, now: Date = new Date()): number {
  const at = now.toISOString();
  const latest = latestClaudeRepliesById(ledger.all());
  let changed = 0;
  for (const cur of latest.values()) {
    if (!isClaudeReplyActive(cur)) continue;
    ledger.append({ kind: 'claude_reply', at, reply: {
      ...cur, state: 'unconfirmed', updatedAt: at, finishedAt: at,
      errorCode: 'daemon_restart', error: 'Hozo restarted while the Claude reply was in flight; delivery is unconfirmed',
    } });
    changed += 1;
  }
  return changed;
}

/**
 * Create (or replay / safely retry) a reply for a Claude Stop item.
 * - one reply per item; one active reply per session (Claude has no concurrent-resume safety)
 * - same text on the same item replays the existing record and never spawns again
 * - explicit same-replyId retry is allowed ONLY for failures proven to happen before sending:
 *   session_active, live_check_failed, claude_unavailable, spawn_failed, cwd_missing.
 * - unconfirmed and post-spawn failures are never retried automatically or via replyId.
 */
export function requestClaudeReply(ledger: Ledger, input: { itemId?: unknown; sessionId?: unknown; text?: unknown; replyId?: unknown }, now: Date = new Date()): StartClaudeReplyResult {
  const itemId = typeof input.itemId === 'string' ? input.itemId.trim() : '';
  if (!itemId) return { ok: false, status: 400, error: 'requestId required' };
  if (input.sessionId !== undefined && typeof input.sessionId !== 'string') return { ok: false, status: 400, error: 'invalid sessionId' };
  if (input.replyId !== undefined && (typeof input.replyId !== 'string' || input.replyId.length === 0)) return { ok: false, status: 400, error: 'invalid replyId' };
  if (typeof input.text !== 'string') return { ok: false, status: 400, error: 'text required' };
  const text = input.text.trim();
  if (!text) return { ok: false, status: 400, error: 'text required' };
  if (text.length > CLAUDE_REPLY_MAX_CHARS) return { ok: false, status: 400, error: 'text too long (max ' + CLAUDE_REPLY_MAX_CHARS + ' characters)' };
  if (/^[\/!]/.test(text)) return { ok: false, status: 400, error: 'reply cannot start with / or ! (that invokes a Claude command, not a normal message)' };

  sweepClaudeReplyTimeouts(ledger, now.getTime());
  const events = ledger.all();
  let request: AttentionRequest | undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e.kind === 'request_received' && e.request.id === itemId) { request = e.request; break; }
  }
  if (!request) return { ok: false, status: 404, error: 'item not found' };
  if (!isClaudeReplyableRequest(request)) return { ok: false, status: 400, error: 'item is not a replyable Claude Stop turn' };
  const ref = request.sourceRef ?? {};
  const sessionId = String(ref.sessionId);
  const cwd = String(ref.cwd);
  if (input.sessionId !== undefined && input.sessionId !== sessionId) return { ok: false, status: 400, error: 'sessionId does not match the item' };
  let cwdOk = false;
  try { cwdOk = statSync(cwd).isDirectory(); } catch { cwdOk = false; }
  if (!cwdOk) return { ok: false, status: 400, error: 'Claude session cwd is not an existing directory' };

  const byId = latestClaudeRepliesById(events);

  if (input.replyId !== undefined) {
    const cur = byId.get(input.replyId as string);
    if (!cur) return { ok: false, status: 404, error: 'unknown replyId' };
    if (cur.itemId !== itemId || cur.sessionId !== sessionId || cur.text !== text || cur.cwd !== cwd) {
      return { ok: false, status: 409, error: 'replyId is bound to different text/session/item' };
    }
    if (cur.state === 'submitting' || cur.state === 'running' || cur.state === 'succeeded') {
      return { ok: true, reply: cur, idempotent: true };
    }
    if (isRetryableClaudeReply(cur)) {
      const otherActive = [...byId.values()].find(r => r.replyId !== cur.replyId && r.sessionId === sessionId && isClaudeReplyActive(r));
      if (otherActive) return { ok: false, status: 409, error: 'a reply is already in progress for this Claude session', replyId: otherActive.replyId };
      const at = now.toISOString();
      const next: ClaudeReplyRecord = { replyId: cur.replyId, itemId, sessionId, cwd, text, state: 'submitting', at: cur.at, updatedAt: at };
      ledger.append({ kind: 'claude_reply', at, reply: next });
      return { ok: true, reply: next, idempotent: false, retry: true };
    }
    return { ok: false, status: 409, error: 'previous Claude reply is not retryable (' + cur.state + (cur.errorCode ? ' / ' + cur.errorCode : '') + ')', replyId: cur.replyId };
  }

  const latestForItem = latestClaudeReplyByItem(events).get(itemId);
  if (latestForItem) {
    if (latestForItem.text === text && latestForItem.sessionId === sessionId && latestForItem.cwd === cwd) {
      return { ok: true, reply: latestForItem, idempotent: true };
    }
    if (isClaudeReplyActive(latestForItem)) return { ok: false, status: 409, error: 'a reply is already in progress for this item', replyId: latestForItem.replyId };
    return { ok: false, status: 409, error: 'this item already has a reply; retry uses the same replyId only when the previous attempt could not start', replyId: latestForItem.replyId };
  }

  const activeSameSession = [...byId.values()].find(r => r.sessionId === sessionId && isClaudeReplyActive(r));
  if (activeSameSession) return { ok: false, status: 409, error: 'a reply is already in progress for this Claude session', replyId: activeSameSession.replyId };

  const replyId = randomUUID();
  const at = now.toISOString();
  const record: ClaudeReplyRecord = { replyId, itemId, sessionId, cwd, text, state: 'submitting', at, updatedAt: at };
  ledger.append({ kind: 'claude_reply', at, reply: record });
  return { ok: true, reply: record, idempotent: false };
}

/** Append-only: submitting → running (the runner has passed preflight and is about to spawn). */
export function markClaudeReplyRunning(ledger: Ledger, replyId: string, now: Date = new Date()): ClaudeReplyRecord | undefined {
  const cur = latestClaudeRepliesById(ledger.all()).get(replyId);
  if (!cur || cur.state !== 'submitting') return undefined;
  const at = now.toISOString();
  const next: ClaudeReplyRecord = { ...cur, state: 'running', startedAt: at, updatedAt: at };
  ledger.append({ kind: 'claude_reply', at, reply: next });
  return next;
}

/** Append-only: record the stream-json system/init session_id while the run is still active. */
export function markClaudeReplyInit(ledger: Ledger, replyId: string, sessionId: string, now: Date = new Date()): ClaudeReplyRecord | undefined {
  const cur = latestClaudeRepliesById(ledger.all()).get(replyId);
  if (!cur || cur.state !== 'running' || cur.initAt) return undefined;
  const at = now.toISOString();
  const next: ClaudeReplyRecord = { ...cur, initAt: at, updatedAt: at, ...(sessionId ? { actualSessionId: sessionId } : {}) };
  next.initSessionId = sessionId;
  ledger.append({ kind: 'claude_reply', at, reply: next });
  return next;
}

/** Append the terminal outcome exactly once (only submitting/running records can transition). */
export function finishClaudeReply(ledger: Ledger, replyId: string, outcome: ClaudeReplyFinish, now: Date = new Date()): ClaudeReplyRecord | undefined {
  const cur = latestClaudeRepliesById(ledger.all()).get(replyId);
  if (!cur || !isClaudeReplyActive(cur)) return undefined;
  const at = now.toISOString();
  const next: ClaudeReplyRecord = { ...cur, state: outcome.state, updatedAt: at, finishedAt: at };
  if (outcome.exitCode !== undefined) next.exitCode = outcome.exitCode;
  if (outcome.resultSubtype !== undefined) next.resultSubtype = outcome.resultSubtype.slice(0, 100);
  if (outcome.isError !== undefined) next.isError = outcome.isError;
  if (outcome.resultSummary !== undefined) next.resultSummary = outcome.resultSummary.slice(0, CLAUDE_REPLY_RESULT_SUMMARY_MAX_CHARS);
  if (outcome.permissionDenials !== undefined) next.permissionDenials = outcome.permissionDenials;
  if (outcome.actualSessionId !== undefined) next.actualSessionId = outcome.actualSessionId;
  if (outcome.initSessionId !== undefined) next.initSessionId = outcome.initSessionId;
  if (outcome.resultSessionId !== undefined) next.resultSessionId = outcome.resultSessionId;
  if (outcome.errorCode !== undefined) next.errorCode = outcome.errorCode;
  if (outcome.error !== undefined) next.error = outcome.error.slice(0, 500);
  ledger.append({ kind: 'claude_reply', at, reply: next });
  return next;
}
