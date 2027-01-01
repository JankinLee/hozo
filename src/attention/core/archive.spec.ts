import test from 'node:test';
import assert from 'node:assert/strict';
import { activeLedgerEvents, distinctRequestReceipts, originalRequestReceipts, requestSnapshots } from './archive.js';
import type { Allocation, AttentionRequest, LedgerEvent } from './types.js';

function rr(id: string, summary: string, at = 't1', extra: Partial<AttentionRequest> = {}): LedgerEvent {
  return { kind: 'request_received', at, request: { id, source: 'test', summary, class: 'signal', priority: 1, ...extra } };
}
function merge(into: string, requestIds: string[], at = 't2'): LedgerEvent {
  return { kind: 'merge', at, requestIds, into };
}
function allocation(id: string, at = 't1'): LedgerEvent {
  const allocation: Allocation = {
    requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', priority: 1,
    visibility: 'listed', mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: at,
  };
  return { kind: 'allocation', at, allocation };
}

test('legacy repeated receipts without a merge stay raw rows; distinct receipts still dedupe by id', () => {
  const legacy: LedgerEvent[] = [rr('old', 'legacy one', 't1'), rr('old', 'legacy two', 't2'), allocation('old', 't1')];
  assert.equal(originalRequestReceipts(legacy).length, 2, 'no merge marker means both legacy rows remain receipt events');
  const distinct = distinctRequestReceipts(legacy);
  assert.deepEqual(distinct.map(e => e.request.id), ['old']);
  assert.equal(distinct[0].request.summary, 'legacy one', 'distinct keeps the first original receipt');
  assert.equal(requestSnapshots(legacy).get('old')?.summary, 'legacy two', 'latest snapshot still wins for active reads');
});

test('same-id snapshots appended after merge are amendments across N:1 and multi-turn bursts', () => {
  const events: LedgerEvent[] = [
    rr('a', 'original a', 't1'),
    allocation('a', 't1'),
    rr('b', 'original b', 't2'),
    merge('a', ['a', 'b'], 't2'),
    rr('a', 'amended a with latest', 't2', { evidenceText: 'A'.repeat(500) + ' A_TAIL' }),
    rr('c', 'original c', 't3'),
    merge('a', ['a', 'b', 'c'], 't3'),
    rr('a', 'amended a again', 't3', { evidenceText: 'A'.repeat(500) + ' A_TAIL' }),
  ];
  assert.deepEqual(originalRequestReceipts(events).map(e => e.request.id), ['a', 'b', 'c']);
  assert.deepEqual(distinctRequestReceipts(events).map(e => e.request.id), ['a', 'b', 'c']);
  const snapshots = requestSnapshots(events);
  assert.equal(snapshots.get('a')?.summary, 'amended a again');
  assert.equal(snapshots.get('a')?.evidenceText, 'A'.repeat(500) + ' A_TAIL');
});

test('N:1 duplicate merge receipts are identical with and without evidenceText, preserving raw rows', () => {
  const base: LedgerEvent[] = [
    rr('a', 'same', 't1'),
    allocation('a', 't1'),
    rr('b', 'same', 't2'),
    merge('a', ['a', 'b'], 't2'),
  ];
  const withoutEvidence = [...base, rr('a', 'same', 't2')];
  const withEvidence = [...base, rr('a', 'same', 't2', { evidenceText: 'E'.repeat(500) + ' E_TAIL' })];
  for (const events of [withoutEvidence, withEvidence]) {
    assert.equal(events.filter(e => e.kind === 'request_received').length, 3, 'raw ledger keeps both originals and the amendment');
    assert.deepEqual(originalRequestReceipts(events).map(e => e.request.id), ['a', 'b']);
    assert.deepEqual(distinctRequestReceipts(events).map(e => e.request.id), ['a', 'b']);
  }
  assert.equal(requestSnapshots(withEvidence).get('a')?.evidenceText, 'E'.repeat(500) + ' E_TAIL');
});

test('an old ledger without merge events still produces distinct receipt counts', () => {
  const oldLedger: LedgerEvent[] = [
    rr('r1', 'first', 't1'),
    rr('r2', 'second', 't2'),
    rr('r1', 'first duplicated legacy row', 't3'),
    allocation('r1', 't1'),
    allocation('r2', 't2'),
  ];
  assert.equal(originalRequestReceipts(oldLedger).length, 3, 'legacy audit rows stay intact');
  assert.deepEqual(distinctRequestReceipts(oldLedger).map(e => e.request.id), ['r1', 'r2']);
  assert.equal(requestSnapshots(oldLedger).get('r1')?.summary, 'first duplicated legacy row');
});
test('activeLedgerEvents excludes codex_reply (and dsh_reply/claude_reply) events of archived items only', () => {
  const events: LedgerEvent[] = [
    rr('codex:s1:t1:complete', 'Codex done', 't1'),
    allocation('codex:s1:t1:complete', 't1'),
    { kind: 'codex_reply', at: 't2', reply: {
      replyId: 'reply-1', itemId: 'codex:s1:t1:complete', threadId: 'thread-1', sessionId: 's1', text: 'go on',
      state: 'succeeded', at: 't2', updatedAt: 't2', turnId: 'turn-2', turnStatus: 'completed', completedAt: 't2',
    } },
    rr('other', 'other item', 't1'),
    allocation('other', 't1'),
    { kind: 'codex_reply', at: 't2', reply: {
      replyId: 'reply-2', itemId: 'other', threadId: 'thread-9', sessionId: 's9', text: 'other reply',
      state: 'running', at: 't2', updatedAt: 't2', turnId: 'turn-9',
    } },
    { kind: 'dsh_reply', at: 't2', reply: { replyId: 'dsh-1', itemId: 'codex:s1:t1:complete', sessionId: 's1', text: 'x', state: 'completed', at: 't2', updatedAt: 't2' } },
    { kind: 'claude_reply', at: 't2', reply: { replyId: 'cl-1', itemId: 'codex:s1:t1:complete', sessionId: 's1', cwd: '/w', text: 'x', state: 'succeeded', at: 't2', updatedAt: 't2' } },
    { kind: 'archive', at: 't3', archiveId: 'a1', triggerRequestId: 'codex:s1:t1:complete', requestIds: ['codex:s1:t1:complete'], scope: 'request', actor: 'user', reason: 'manual_archive' },
  ];
  const active = activeLedgerEvents(events);
  assert.equal(active.some(e => e.kind === 'codex_reply' && e.reply.itemId === 'codex:s1:t1:complete'), false, 'archived item codex_reply event is filtered');
  assert.equal(active.some(e => e.kind === 'dsh_reply' && e.reply.itemId === 'codex:s1:t1:complete'), false, 'archived item dsh_reply event is filtered');
  assert.equal(active.some(e => e.kind === 'claude_reply' && e.reply.itemId === 'codex:s1:t1:complete'), false, 'archived item claude_reply event is filtered');
  assert.equal(active.some(e => e.kind === 'codex_reply' && e.reply.itemId === 'other'), true, 'codex_reply of a non-archived item stays active');
  assert.equal(active.some(e => e.kind === 'request_received' && e.request.id === 'codex:s1:t1:complete'), false);
  // Raw ledger is untouched: archive never deletes or rewrites history.
  assert.equal(events.some(e => e.kind === 'codex_reply' && e.reply.itemId === 'codex:s1:t1:complete'), true);
  assert.equal(events.length, 9, 'activeLedgerEvents returns a filtered view, not a mutation');
});
