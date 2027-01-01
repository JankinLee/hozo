import { randomUUID } from 'node:crypto';
import type { Ledger } from '../../infrastructure/ledger.js';
import type { AttentionRequest, DshReplyRecord, LedgerEvent } from '../../core/types.js';

/** R14: maximum accepted Hozo→DSH reply text length (characters, after trim). */
export const DSH_REPLY_MAX_CHARS = 4000;
/** Submitted but never acknowledged by DSH: mark unconfirmed instead of resending forever. */
export const DSH_REPLY_SUBMIT_TIMEOUT_MS = 120_000;
/** Accepted by DSH but no completed turn_end observed: mark unconfirmed, never success. */
export const DSH_REPLY_ACCEPT_TIMEOUT_MS = 30 * 60_000;

export interface DshReplyJob {
  requestId: string;
  sessionId: string;
  text: string;
  mode: 'queue';
}

export interface DshReplyResult {
  ok: boolean;
  error?: string;
  reply?: DshReplyRecord;
  idempotent?: boolean;
}

export interface StartDshReplyResult extends DshReplyResult {
  /** HTTP status the route should use on failure. */
  status?: number;
  /** Existing replyId involved in a conflict (409), when known. */
  replyId?: string;
}

/** Latest snapshot per replyId (ledger event order; later events win). */
export function latestDshRepliesById(events: LedgerEvent[]): Map<string, DshReplyRecord> {
  const out = new Map<string, DshReplyRecord>();
  for (const e of events) if (e.kind === 'dsh_reply') out.set(e.reply.replyId, e.reply);
  return out;
}

/** Latest reply for an attention request (ledger event order; used for the card state and double-click). */
export function latestDshReplyByItem(events: LedgerEvent[]): Map<string, DshReplyRecord> {
  const out = new Map<string, DshReplyRecord>();
  for (const e of events) if (e.kind === 'dsh_reply') out.set(e.reply.itemId, e.reply);
  return out;
}

/** Whether a request is a DSH turn_end card (the only DSH items Hozo can reply to for now). */
export function isDshTurnEndRequest(request: AttentionRequest | undefined): boolean {
  if (!request || request.source !== 'dsh') return false;
  const ref = request.sourceRef;
  if (!ref || typeof ref.sessionId !== 'string' || ref.sessionId.length === 0) return false;
  if (typeof ref.turn === 'number' && Number.isFinite(ref.turn)) return true;
  return request.id.startsWith('dsh:') && request.id.includes(':turn_end:');
}

/** Derived display view; time-based timeout is shown even before the next sweep persists it. */
export function dshReplyView(record: DshReplyRecord, nowMs: number = Date.now()): DshReplyRecord {
  const t = Date.parse(record.updatedAt);
  if (Number.isFinite(t)) {
    if (record.state === 'submitted' && nowMs - t > DSH_REPLY_SUBMIT_TIMEOUT_MS) return { ...record, state: 'timeout', errorCode: record.errorCode ?? 'ack_timeout', error: record.error ?? 'DSH did not acknowledge the reply' };
    if (record.state === 'accepted' && nowMs - t > DSH_REPLY_ACCEPT_TIMEOUT_MS) return { ...record, state: 'timeout', errorCode: record.errorCode ?? 'completion_timeout', error: record.error ?? 'DSH did not report a completed turn' };
  }
  return record;
}

/** Persist timeout transitions for stale submitted/accepted records. Never touches completed records. */
export function sweepDshReplyTimeouts(ledger: Ledger, nowMs: number = Date.now()): number {
  const now = new Date(nowMs).toISOString();
  const latest = latestDshRepliesById(ledger.all());
  let changed = 0;
  for (const cur of latest.values()) {
    const t = Date.parse(cur.updatedAt);
    if (!Number.isFinite(t)) continue;
    if (cur.state === 'submitted' && nowMs - t > DSH_REPLY_SUBMIT_TIMEOUT_MS) {
      ledger.append({ kind: 'dsh_reply', at: now, reply: {
        ...cur, state: 'timeout', updatedAt: now, errorCode: 'ack_timeout', error: 'DSH did not acknowledge the reply',
      } });
      changed += 1;
    } else if (cur.state === 'accepted' && nowMs - t > DSH_REPLY_ACCEPT_TIMEOUT_MS) {
      ledger.append({ kind: 'dsh_reply', at: now, reply: {
        ...cur, state: 'timeout', updatedAt: now, errorCode: 'completion_timeout', error: 'DSH did not report a completed turn',
      } });
      changed += 1;
    }
  }
  return changed;
}

/** Jobs for the DSH host plugin: only still-submitted records, oldest first. Same replyId on every retry. */
export function nextDshReplyJobs(ledger: Ledger, options: { excludeSessionIds?: string[]; now?: Date } = {}): DshReplyJob[] {
  const now = options.now ?? new Date();
  sweepDshReplyTimeouts(ledger, now.getTime());
  const excluded = new Set(options.excludeSessionIds ?? []);
  return [...latestDshRepliesById(ledger.all()).values()]
    .filter(r => r.state === 'submitted' && !excluded.has(r.sessionId))
    .sort((a, b) => a.at.localeCompare(b.at))
    .map(r => ({ requestId: r.replyId, sessionId: r.sessionId, text: r.text, mode: 'queue' as const }));
}

/**
 * Create (or replay) a reply for a DSH turn_end item.
 * - new replyId per new message; edits after submission are not accepted (immutable text)
 * - same text while submitted/accepted → idempotent replay (double-click)
 * - timeout/failed retry must pass the existing replyId; text/session must match
 */
export function requestDshReply(ledger: Ledger, input: { itemId?: unknown; sessionId?: unknown; text?: unknown; replyId?: unknown }, now: Date = new Date()): StartDshReplyResult {
  const itemId = typeof input.itemId === 'string' ? input.itemId.trim() : '';
  if (!itemId) return { ok: false, status: 400, error: 'requestId required' };
  if (input.sessionId !== undefined && typeof input.sessionId !== 'string') return { ok: false, status: 400, error: 'invalid sessionId' };
  if (input.replyId !== undefined && (typeof input.replyId !== 'string' || input.replyId.length === 0)) return { ok: false, status: 400, error: 'invalid replyId' };
  if (typeof input.text !== 'string') return { ok: false, status: 400, error: 'text required' };
  const text = input.text.trim();
  if (!text) return { ok: false, status: 400, error: 'text required' };
  if (Array.from(text).length > DSH_REPLY_MAX_CHARS) return { ok: false, status: 400, error: 'text too long (max ' + DSH_REPLY_MAX_CHARS + ' characters)' };

  sweepDshReplyTimeouts(ledger, now.getTime());
  const events = ledger.all();
  let request: AttentionRequest | undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e.kind === 'request_received' && e.request.id === itemId) { request = e.request; break; }
  }
  if (!request) return { ok: false, status: 404, error: 'item not found' };
  if (!isDshTurnEndRequest(request)) return { ok: false, status: 400, error: 'item is not a DSH turn_end' };
  const sessionId = typeof request.sourceRef?.sessionId === 'string' ? request.sourceRef.sessionId : '';
  if (!sessionId) return { ok: false, status: 400, error: 'DSH turn_end item has no sessionId' };
  if (input.sessionId !== undefined && input.sessionId !== sessionId) return { ok: false, status: 400, error: 'sessionId does not match the item' };

  const byId = latestDshRepliesById(events);
  if (input.replyId !== undefined) {
    const cur = byId.get(input.replyId as string);
    if (!cur) return { ok: false, status: 404, error: 'unknown replyId' };
    if (cur.itemId !== itemId || cur.sessionId !== sessionId || cur.text !== text) return { ok: false, status: 409, error: 'replyId is bound to different text/session/item' };
    if (cur.state === 'submitted' || cur.state === 'accepted' || cur.state === 'completed') return { ok: true, reply: cur, idempotent: true };
    if (cur.state === 'failed' && typeof cur.errorCode === 'string' && cur.errorCode.startsWith('turn_')) return { ok: false, status: 409, error: 'the correlated turn already ended; handle the new turn_end card instead' };
    if (cur.state === 'timeout' && cur.errorCode !== 'ack_timeout') return { ok: false, status: 409, error: 'DSH already accepted this prompt; the same requestId cannot re-run it — check DSH instead' };
    // timeout after ack_timeout / pre-turn failed: explicit user retry only; reuse the exact same replyId (= DSH requestId).
    const at = now.toISOString();
    const next: DshReplyRecord = { ...cur, state: 'submitted', updatedAt: at };
    delete next.errorCode;
    delete next.error;
    delete next.acceptedAt;
    delete next.completedAt;
    delete next.turn;
    delete next.reason;
    ledger.append({ kind: 'dsh_reply', at, reply: next });
    return { ok: true, reply: next, idempotent: false };
  }

  const latestForItem = latestDshReplyByItem(events).get(itemId);
  if (latestForItem) {
    if (latestForItem.state === 'submitted' || latestForItem.state === 'accepted') {
      if (latestForItem.text === text && latestForItem.sessionId === sessionId) return { ok: true, reply: latestForItem, idempotent: true };
      return { ok: false, status: 409, error: 'a reply is already in progress for this item', replyId: latestForItem.replyId };
    }
    return { ok: false, status: 409, error: 'this item already has a reply; retry uses the same replyId', replyId: latestForItem.replyId };
  }

  const replyId = randomUUID();
  const at = now.toISOString();
  const record: DshReplyRecord = { replyId, itemId, sessionId, text, state: 'submitted', at, updatedAt: at };
  ledger.append({ kind: 'dsh_reply', at, reply: record });
  return { ok: true, reply: record, idempotent: false };
}

/** Apply the DSH host plugin's ack: accepted only changes state; rejected is a terminal failed receipt. */
export function applyDshReplyAck(ledger: Ledger, payload: Record<string, unknown>, now: Date = new Date()): DshReplyResult {
  const replyId = typeof payload.requestId === 'string' ? payload.requestId : '';
  if (!replyId) return { ok: false, error: 'requestId required' };
  const state = payload.state;
  if (state !== 'accepted' && state !== 'rejected') return { ok: false, error: 'state must be accepted or rejected' };
  const cur = latestDshRepliesById(ledger.all()).get(replyId);
  if (!cur) return { ok: false, error: 'unknown replyId' };
  const at = now.toISOString();
  if (state === 'accepted') {
    if (cur.state === 'accepted' || cur.state === 'completed' || cur.state === 'failed') return { ok: true, reply: cur, idempotent: true };
    const next: DshReplyRecord = { ...cur, state: 'accepted', acceptedAt: at, updatedAt: at };
    delete next.errorCode;
    delete next.error;
    ledger.append({ kind: 'dsh_reply', at, reply: next });
    return { ok: true, reply: next };
  }
  if (cur.state === 'accepted' || cur.state === 'completed' || cur.state === 'failed') return { ok: true, reply: cur, idempotent: true };
  const errorCode = typeof payload.code === 'string' && payload.code ? payload.code.slice(0, 100) : 'ack_rejected';
  const error = typeof payload.message === 'string' && payload.message ? payload.message.slice(0, 500) : errorCode;
  const next: DshReplyRecord = { ...cur, state: 'failed', updatedAt: at, errorCode, error };
  ledger.append({ kind: 'dsh_reply', at, reply: next });
  return { ok: true, reply: next };
}

/** Correlate a turn_end with reply requestIds: only reason.kind === 'completed' marks completed. */
export function applyDshReplyTurnEnd(ledger: Ledger, payload: Record<string, unknown>, now: Date = new Date()): number {
  const ids = Array.isArray(payload.reply_request_ids)
    ? payload.reply_request_ids.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [];
  if (ids.length === 0) return 0;
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : '';
  const turn = typeof payload.turn === 'number' && Number.isFinite(payload.turn) ? payload.turn : undefined;
  const reason = payload.reason;
  const reasonKind = typeof reason === 'object' && reason !== null && typeof (reason as { kind?: unknown }).kind === 'string'
    ? String((reason as { kind: string }).kind)
    : (typeof reason === 'string' && reason ? reason : 'unknown');
  const at = now.toISOString();
  const latest = latestDshRepliesById(ledger.all());
  const seen = new Set<string>();
  let changed = 0;
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const cur = latest.get(id);
    if (!cur) continue;
    if (sessionId && cur.sessionId !== sessionId) continue;
    if (cur.state === 'completed') continue;
    const next: DshReplyRecord = { ...cur, state: reasonKind === 'completed' ? 'completed' : 'failed', updatedAt: at, reason: reasonKind };
    if (turn !== undefined) next.turn = turn;
    if (reasonKind === 'completed') {
      next.completedAt = at;
      delete next.errorCode;
      delete next.error;
    } else {
      next.errorCode = 'turn_' + reasonKind;
      next.error = 'DSH turn ended: ' + reasonKind;
    }
    ledger.append({ kind: 'dsh_reply', at, reply: next });
    changed += 1;
  }
  return changed;
}
