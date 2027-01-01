import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../../infrastructure/ledger.js';
import type { AttentionRequest } from '../../core/types.js';
import {
  CODEX_REPLY_MAX_CHARS,
  applyCodexReplyTurnCompleted,
  codexReplyView,
  failActiveCodexReplies,
  finishCodexReply,
  isCodexReplyActive,
  isCodexReplyableRequest,
  isRetryableCodexReply,
  latestCodexRepliesById,
  latestCodexReplyByItem,
  markCodexReplyBeforeSendFailed,
  markCodexReplyRunning,
  markCodexReplyUnconfirmed,
  reconcileCodexRepliesOnRestart,
  requestCodexReply,
  sweepCodexReplyTimeouts,
} from './codex-reply.js';

function withLedger<T>(fn: (ledger: Ledger, dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-reply-'));
  try { return fn(new Ledger(join(dir, 'ledger.jsonl')), dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function transcriptCard(overrides: Partial<AttentionRequest> = {}): AttentionRequest {
  return {
    id: 'codex:s1:t1:complete',
    source: 'codex',
    summary: 'Codex 任务完成',
    class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output',
    sourceRef: { sessionId: 's1', threadId: 'thread-1', origin: 'transcript-turn-end', turnId: 't1', transcriptEvent: 'task_complete' },
    ...overrides,
  };
}

function seed(ledger: Ledger, request: AttentionRequest = transcriptCard()): void {
  ledger.append({ kind: 'request_received', at: '2027-01-01T00:00:00.000Z', request });
}

const NOW = new Date('2027-01-01T01:00:00.000Z');

test('Codex reply targets: only transcript turn-end cards (new origin marker and legacy id shape)', () => {
  assert.equal(isCodexReplyableRequest(transcriptCard()), true);
  assert.equal(isCodexReplyableRequest(transcriptCard({ id: 'codex:s1:t1:aborted', sourceRef: { sessionId: 's1' } })), true, 'legacy transcript card id (complete/aborted) stays replyable');
  assert.equal(isCodexReplyableRequest(transcriptCard({ sourceRef: { sessionId: 's1', origin: 'transcript-turn-end' }, id: 'custom-id' })), true, 'explicit origin marker wins over id shape');
  assert.equal(isCodexReplyableRequest(transcriptCard({ id: 'codex:approval:abc', sourceRef: { sessionId: 's1', approvalRequestId: 'b', codexApprovalMethod: 'item/commandExecution/requestApproval', threadId: 'thread-1' } })), false, 'approval cards are never reply targets');
  assert.equal(isCodexReplyableRequest(transcriptCard({ id: 'codex:question:abc', sourceRef: { sessionId: 's1', questionRequestId: 'q', codexQuestionMethod: 'item/tool/requestUserInput', threadId: 'thread-1' } })), false, 'question cards are never reply targets');
  assert.equal(isCodexReplyableRequest(transcriptCard({ id: 'codex:s2:t2:complete', sourceRef: { sessionId: 's2' } })), true, 'legacy transcript-complete card without origin marker stays replyable');
  assert.equal(isCodexReplyableRequest(transcriptCard({ id: 'codex:approval:abc', sourceRef: {} })), false, 'no sessionId');
  assert.equal(isCodexReplyableRequest(transcriptCard({ id: 'codex:approval:0123:complete', sourceRef: { sessionId: 's1', approvalRequestId: 'x' } })), false, 'approval marker blocks even a complete-looking id');
  assert.equal(isCodexReplyableRequest(transcriptCard({ source: 'dsh' })), false);
  assert.equal(isCodexReplyableRequest(transcriptCard({ id: 'handwritten-1', sourceRef: { sessionId: 's1' } })), false, 'arbitrary hand-authored request is not replyable');
  assert.equal(isCodexReplyableRequest(transcriptCard({ id: 'codex:manual:complete', sourceRef: { sessionId: 's1' } })), false, 'a codex-shaped id for another session segment is not a legacy transcript card');
  assert.equal(isCodexReplyableRequest(transcriptCard({ id: 'codex:s9:t9:complete', sourceRef: { sessionId: 's1' } })), false, 'legacy id session segment must match sourceRef.sessionId');
  assert.equal(isCodexReplyableRequest(undefined), false);
});

test('requestCodexReply creates a submitting record and enforces text/session/target validation', () => withLedger((ledger) => {
  seed(ledger);
  assert.equal(requestCodexReply(ledger, { itemId: '', text: 'hi' }, NOW).status, 400);
  assert.equal(requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: '   ' }, NOW).code, 'text_required');
  assert.equal(requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'x'.repeat(CODEX_REPLY_MAX_CHARS + 1) }, NOW).code, 'text_too_long');
  assert.equal(requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'hi', sessionId: 'other' }, NOW).code, 'session_mismatch');
  const res = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: '  please continue  ', sessionId: 's1' }, NOW);
  assert.equal(res.ok, true);
  assert.equal(res.idempotent, false);
  assert.equal(res.reply?.state, 'submitting');
  assert.equal(res.reply?.itemId, 'codex:s1:t1:complete');
  assert.equal(res.reply?.threadId, 'thread-1');
  assert.equal(res.reply?.sessionId, 's1');
  assert.equal(res.reply?.text, 'please continue', 'text is trimmed and stored as the user-authored reply');
  assert.equal(res.reply?.at, NOW.toISOString());
  assert.equal(ledger.all().filter(e => e.kind === 'codex_reply').length, 1);
}));

test('requestCodexReply rejects non-transcript targets and missing/ambiguous thread mappings fail closed', () => withLedger((ledger) => {
  seed(ledger);
  seed(ledger, { id: 'codex:approval:abc', source: 'codex', summary: 'approval', class: 'decide', priority: 2, sourceRef: { sessionId: 's1', threadId: 'thread-1', approvalRequestId: 'x', codexApprovalMethod: 'item/commandExecution/requestApproval' } });
  seed(ledger, { id: 'codex:s9:t9:complete', source: 'codex', summary: 'legacy', class: 'outcome', priority: 1, sourceRef: { sessionId: 's9' } });
  assert.equal(requestCodexReply(ledger, { itemId: 'codex:approval:abc', text: 'hi' }, NOW).code, 'invalid_target');
  const noResolver = requestCodexReply(ledger, { itemId: 'codex:s9:t9:complete', text: 'hi' }, NOW);
  assert.equal(noResolver.ok, false);
  assert.equal(noResolver.status, 409);
  assert.equal(noResolver.code, 'thread_map_unavailable');
  assert.equal(ledger.all().filter(e => e.kind === 'codex_reply').length, 0, 'no record is created when the target cannot be mapped');
  const ambiguous = requestCodexReply(ledger, { itemId: 'codex:s9:t9:complete', text: 'hi' }, NOW, { resolveThreadId: () => ({ ok: false, code: 'thread_map_unavailable', error: 'more than one thread' }) });
  assert.equal(ambiguous.code, 'thread_map_unavailable');
  const mapped = requestCodexReply(ledger, { itemId: 'codex:s9:t9:complete', text: 'hi' }, NOW, { resolveThreadId: (_r, sid) => sid === 's9' ? { ok: true, threadId: 'thread-9' } : { ok: false } });
  assert.equal(mapped.ok, true);
  assert.equal(mapped.reply?.threadId, 'thread-9', 'unique attacher mapping fills the threadId for a legacy card');
}));

test('idempotency: double-click returns the same record, different text conflicts, one active reply per thread', () => withLedger((ledger) => {
  seed(ledger);
  seed(ledger, { id: 'codex:s1:t2:complete', source: 'codex', summary: 'second', class: 'outcome', priority: 1, sourceRef: { sessionId: 's1', threadId: 'thread-1', origin: 'transcript-turn-end' } });
  const first = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'go on' }, NOW);
  const second = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'go on' }, NOW);
  assert.equal(second.idempotent, true);
  assert.equal(second.reply?.replyId, first.reply?.replyId);
  assert.equal(ledger.all().filter(e => e.kind === 'codex_reply').length, 1, 'double-click never creates a second reply record');
  const diff = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'other' }, NOW);
  assert.equal(diff.ok, false);
  assert.equal(diff.code, 'item_in_progress');
  assert.equal(diff.status, 409);
  const otherItem = requestCodexReply(ledger, { itemId: 'codex:s1:t2:complete', text: 'go on' }, NOW);
  assert.equal(otherItem.ok, false);
  assert.equal(otherItem.code, 'thread_active', 'a second reply on the same thread is rejected while one is active');

  // Another item's reply becomes active after a safe pre-send failure: retrying the failed item is
  // rejected while that reply is in progress, so two replies never race on one thread.
  seed(ledger, { id: 'codex:s1:t3:complete', source: 'codex', summary: 'third', class: 'outcome', priority: 1, sourceRef: { sessionId: 's1', threadId: 'thread-1', origin: 'transcript-turn-end' } });
  const third = requestCodexReply(ledger, { itemId: 'codex:s1:t3:complete', text: 'third text' }, NOW);
  assert.equal(third.ok, false, 'the thread still has the active first reply');
  markCodexReplyBeforeSendFailed(ledger, first.reply!.replyId, 'thread_active', 'Codex thread has an active turn', NOW);
  const retryOnce = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'go on', replyId: first.reply!.replyId }, NOW);
  assert.equal(retryOnce.retry, true, 'the failed reply can be retried once the thread has no active reply');
  markCodexReplyBeforeSendFailed(ledger, first.reply!.replyId, 'turn_start_rejected', 'rejected once more', NOW);
  const competing = requestCodexReply(ledger, { itemId: 'codex:s1:t2:complete', text: 'competing' }, NOW);
  assert.equal(competing.ok, true, 'a different item can reply while the failed record is terminal');
  const blockedRetry = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'go on', replyId: first.reply!.replyId }, NOW);
  assert.equal(blockedRetry.ok, false);
  assert.equal(blockedRetry.code, 'thread_active', 'retry is blocked while another reply on the same thread is active');
  assert.equal(blockedRetry.replyId, competing.reply?.replyId);
}));

test('explicit retry is allowed only for pre-send failed records with the same replyId and text', () => withLedger((ledger) => {
  seed(ledger);
  const first = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'go on' }, NOW);
  const replyId = first.reply!.replyId;
  markCodexReplyRunning(ledger, replyId, 'turn-1', NOW);
  finishCodexReply(ledger, replyId, { state: 'failed', turnStatus: 'failed', errorCode: 'turn_failed', error: 'Codex turn failed' }, NOW);
  const noRetry = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'go on', replyId }, NOW);
  assert.equal(noRetry.ok, false);
  assert.equal(noRetry.code, 'reply_not_retryable');
  assert.equal(isRetryableCodexReply(latestCodexRepliesById(ledger.all()).get(replyId)), false, 'a turn that actually failed is not retryable via the same replyId');

  // another item with a fresh record: pre-send failure IS retryable with the same replyId
  seed(ledger, { id: 'codex:s1:t3:complete', source: 'codex', summary: 'third', class: 'outcome', priority: 1, sourceRef: { sessionId: 's1', threadId: 'thread-1', origin: 'transcript-turn-end' } });
  const fresh = requestCodexReply(ledger, { itemId: 'codex:s1:t3:complete', text: 'try' }, NOW);
  const freshId = fresh.reply!.replyId;
  markCodexReplyBeforeSendFailed(ledger, freshId, 'thread_active', 'Codex thread has an active turn', NOW);
  assert.equal(isRetryableCodexReply(latestCodexRepliesById(ledger.all()).get(freshId)), true);
  const noId = requestCodexReply(ledger, { itemId: 'codex:s1:t3:complete', text: 'try' }, NOW);
  assert.equal(noId.code, 'reply_not_retryable');
  assert.equal(noId.idempotent, undefined);
  const sameReplyIdDifferentText = requestCodexReply(ledger, { itemId: 'codex:s1:t3:complete', text: 'changed', replyId: freshId }, NOW);
  assert.equal(sameReplyIdDifferentText.code, 'reply_conflict');
  const retry = requestCodexReply(ledger, { itemId: 'codex:s1:t3:complete', text: 'try', replyId: freshId }, NOW);
  assert.equal(retry.ok, true);
  assert.equal(retry.retry, true);
  assert.equal(retry.idempotent, false);
  assert.equal(retry.reply?.state, 'submitting');
  assert.equal(retry.reply?.replyId, freshId, 'retry reuses the exact same replyId');
  assert.equal(retry.reply?.errorCode, undefined);
  assert.equal(retry.reply?.at, fresh.reply?.at, 'the original created-at is kept');
}));

test('unconfirmed records can never be retried via replyId or auto-upgraded', () => withLedger((ledger) => {
  seed(ledger);
  const first = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'go' }, NOW);
  const replyId = first.reply!.replyId;
  markCodexReplyRunning(ledger, replyId, 'turn-1', NOW);
  const unc = markCodexReplyUnconfirmed(ledger, replyId, 'connection_lost', 'connection closed', NOW);
  assert.equal(unc?.state, 'unconfirmed');
  const retry = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'go', replyId }, NOW);
  assert.equal(retry.ok, false);
  assert.equal(retry.code, 'reply_unconfirmed');
  const plain = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'go' }, NOW);
  assert.equal(plain.ok, false);
  assert.equal(plain.code, 'item_already_replied');
  assert.equal(applyCodexReplyTurnCompleted(ledger, { threadId: 'thread-1', turnId: 'turn-1', status: 'completed' }, NOW), undefined, 'a late completed event never upgrades an unconfirmed reply');
  assert.equal(latestCodexRepliesById(ledger.all()).get(replyId)?.state, 'unconfirmed');
}));

test('turn/completed correlation: exact threadId+turnId, only completed succeeds, failed/interrupted fail, mismatch ignored', () => withLedger((ledger) => {
  const start = (itemId: string, turnId: string) => {
    seed(ledger, { id: itemId, source: 'codex', summary: 'x', class: 'outcome', priority: 1, sourceRef: { sessionId: 's1', threadId: 'thread-1', origin: 'transcript-turn-end' } });
    const r = requestCodexReply(ledger, { itemId, text: 'go' }, NOW).reply!;
    markCodexReplyRunning(ledger, r.replyId, turnId, NOW);
    return r.replyId;
  };
  const okId = start('codex:s1:t1:complete', 'turn-ok');
  assert.equal(applyCodexReplyTurnCompleted(ledger, { threadId: 'thread-2', turnId: 'turn-ok', status: 'completed' }, NOW), undefined, 'wrong thread ignored');
  assert.equal(applyCodexReplyTurnCompleted(ledger, { threadId: 'thread-1', turnId: 'turn-other', status: 'completed' }, NOW), undefined, 'wrong turn ignored');
  const ok = applyCodexReplyTurnCompleted(ledger, { threadId: 'thread-1', turnId: 'turn-ok', status: 'completed' }, NOW);
  assert.equal(ok?.state, 'succeeded');
  assert.equal(ok?.completedAt, NOW.toISOString());
  assert.equal(ok?.turnStatus, 'completed');
  assert.equal(ok?.errorCode, undefined, 'success carries no fabricated error');
  assert.equal(applyCodexReplyTurnCompleted(ledger, { threadId: 'thread-1', turnId: 'turn-ok', status: 'failed' }, NOW), undefined, 'duplicate event cannot overwrite a terminal record');

  const failId = start('codex:s1:t2:complete', 'turn-fail');
  const failed = applyCodexReplyTurnCompleted(ledger, { threadId: 'thread-1', turnId: 'turn-fail', status: 'failed' }, NOW);
  assert.equal(failed?.state, 'failed');
  assert.equal(failed?.errorCode, 'turn_failed');
  assert.equal(failed?.completedAt, undefined);

  const intId = start('codex:s1:t3:complete', 'turn-int');
  const interrupted = applyCodexReplyTurnCompleted(ledger, { threadId: 'thread-1', turnId: 'turn-int', status: 'interrupted' }, NOW);
  assert.equal(interrupted?.state, 'failed');
  assert.equal(interrupted?.errorCode, 'turn_interrupted');

  const oddId = start('codex:s1:t4:complete', 'turn-odd');
  const odd = applyCodexReplyTurnCompleted(ledger, { threadId: 'thread-1', turnId: 'turn-odd', status: 'weird status with spaces' }, NOW);
  assert.equal(odd?.state, 'unconfirmed');
  assert.equal(odd?.turnStatus, 'unknown');
  assert.equal(odd?.errorCode, 'turn_status_unknown');
  assert.equal(latestCodexRepliesById(ledger.all()).get(okId)?.state, 'succeeded');
  assert.equal(latestCodexRepliesById(ledger.all()).get(failId)?.state, 'failed');
  assert.equal(latestCodexRepliesById(ledger.all()).get(intId)?.state, 'failed');
  assert.equal(latestCodexRepliesById(ledger.all()).get(oddId)?.state, 'unconfirmed');
}));

test('timeouts and restart/detach sweeps turn only active records into unconfirmed', () => withLedger((ledger) => {
  seed(ledger);
  const first = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'go' }, NOW).reply!;
  // derived view shows timeout before the sweep persists it
  assert.equal(codexReplyView(first, NOW.getTime() + 5 * 60_000).state, 'unconfirmed');
  assert.equal(sweepCodexReplyTimeouts(ledger, NOW.getTime() + 5 * 60_000), 1);
  assert.equal(latestCodexRepliesById(ledger.all()).get(first.replyId)?.state, 'unconfirmed');
  assert.equal(latestCodexRepliesById(ledger.all()).get(first.replyId)?.errorCode, 'timeout');
  assert.equal(sweepCodexReplyTimeouts(ledger, NOW.getTime() + 10 * 60_000), 0, 'terminal records are never swept again');

  seed(ledger, { id: 'codex:s1:t2:complete', source: 'codex', summary: 'x', class: 'outcome', priority: 1, sourceRef: { sessionId: 's1', threadId: 'thread-2', origin: 'transcript-turn-end' } });
  const second = requestCodexReply(ledger, { itemId: 'codex:s1:t2:complete', text: 'go' }, NOW).reply!;
  markCodexReplyRunning(ledger, second.replyId, 'turn-2', NOW);
  assert.equal(isCodexReplyActive(latestCodexRepliesById(ledger.all()).get(second.replyId)), true);
  assert.equal(reconcileCodexRepliesOnRestart(ledger, new Date('2027-01-01T02:00:00.000Z')), 1);
  const afterRestart = latestCodexRepliesById(ledger.all()).get(second.replyId)!;
  assert.equal(afterRestart.state, 'unconfirmed');
  assert.equal(afterRestart.errorCode, 'daemon_restart');
  assert.equal(finishCodexReply(ledger, second.replyId, { state: 'succeeded' }, new Date('2027-01-01T02:00:01.000Z')), undefined, 'restart unconfirmed is terminal');
  assert.equal(applyCodexReplyTurnCompleted(ledger, { threadId: 'thread-2', turnId: 'turn-2', status: 'completed' }, new Date('2027-01-01T02:00:02.000Z')), undefined);

  seed(ledger, { id: 'codex:s1:t3:complete', source: 'codex', summary: 'x', class: 'outcome', priority: 1, sourceRef: { sessionId: 's1', threadId: 'thread-3', origin: 'transcript-turn-end' } });
  const third = requestCodexReply(ledger, { itemId: 'codex:s1:t3:complete', text: 'go' }, NOW).reply!;
  assert.equal(failActiveCodexReplies(ledger, 'source_disabled', NOW), 1);
  assert.equal(latestCodexRepliesById(ledger.all()).get(third.replyId)?.errorCode, 'source_disabled');
}));

test('old ledger without codex_reply records stays read-compatible and never invents a reply or success', () => withLedger((ledger) => {
  seed(ledger);
  const events = ledger.all();
  assert.equal(latestCodexReplyByItem(events).size, 0);
  assert.equal(latestCodexRepliesById(events).size, 0);
  assert.equal(events.some(e => e.kind === 'codex_reply'), false);
  const seeded = requestCodexReply(ledger, { itemId: 'codex:s1:t1:complete', text: 'go' }, NOW);
  assert.equal(seeded.ok, true);
  assert.equal(latestCodexReplyByItem(ledger.all()).get('codex:s1:t1:complete')?.replyId, seeded.reply?.replyId);
}));
