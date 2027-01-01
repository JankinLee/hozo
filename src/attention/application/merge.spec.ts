import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dedupeKey, findDuplicate } from './merge.js';
import { DSH_BURST_WINDOW_MS, findDshBurst, isDshOutcomeTurnEnd, parseDshTurnEndId } from './merge.js';
import type { Allocation, AttentionRequest, LedgerEvent } from '../core/types.js';

const r1: AttentionRequest = { id: 'r1', source: 'feishu', summary: 'CI 红', class: 'signal', priority: 1 };
const r2: AttentionRequest = { id: 'r2', source: 'feishu', summary: 'ci 红', class: 'signal', priority: 1 };

const events: LedgerEvent[] = [
  { kind: 'request_received', at: 't', request: r1 },
  { kind: 'allocation', at: 't', allocation: { requestIds: ['r1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: 't' } },
];

test('dedupeKey normalizes source + summary', () => {
  assert.equal(dedupeKey(r1), dedupeKey(r2));
});

test('findDuplicate returns the existing allocation', () => {
  const d = findDuplicate(r2, events);
  assert.equal(d?.requestId, 'r1');
  assert.deepEqual(d?.allocationRequestIds, ['r1']);
});

test('different summary is not a duplicate', () => {
  assert.equal(findDuplicate({ ...r1, id: 'r3', summary: '别的' }, events), null);
});

test('a noMerge source-action request is never a merge target for a later ordinary request', () => {
  const approval = { ...r1, id: 'ap1', summary: 'CI 红', class: 'decide' as const, noMerge: true };
  const ev: LedgerEvent[] = [
    { kind: 'request_received', at: 't', request: approval },
    { kind: 'allocation', at: 't', allocation: { requestIds: ['ap1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: 't' } },
  ];
  assert.equal(findDuplicate(r2, ev), null);
});

function dshOutcome(turn: number, at: string, session = 'session-a', extra: Partial<AttentionRequest> = {}): AttentionRequest {
  return {
    id: 'dsh:' + session + ':turn_end:' + turn,
    source: 'dsh',
    summary: 'AUDIT_RESULT step ' + turn,
    class: 'outcome',
    priority: 1,
    kind: 'status',
    receivedAt: at,
    evidenceRefs: ['dsh:' + session + ':' + turn],
    provenance: 'agent_output',
    ...extra,
  };
}

function allocOf(requestId: string, requestIds: string[] = [requestId], extra: Partial<Allocation> = {}): LedgerEvent {
  return {
    kind: 'allocation',
    at: '2026-12-17T10:48:38.433Z',
    allocation: {
      requestIds, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1,
      visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'x', revision: 1,
      decidedAt: '2026-12-17T10:48:38.433Z', ...extra,
    },
  };
}

test('findDshBurst follows the real ledger gaps: same-session outcome turn_end 1/2/3 span 2m15s', () => {
  const t1 = dshOutcome(1, '2026-12-17T10:48:34.137Z');
  const t2 = dshOutcome(2, '2026-12-17T10:50:23.203Z');
  const t3 = dshOutcome(3, '2026-12-17T10:50:48.776Z');
  const first: LedgerEvent[] = [
    { kind: 'request_received', at: t1.receivedAt!, request: t1 },
    allocOf(t1.id),
  ];
  const m = findDshBurst(t2, first);
  assert.equal(m?.anchorId, t1.id);
  assert.equal(m?.sessionId, 'session-a');
  assert.deepEqual(m?.requestIds, [t1.id]);
  assert.equal(m?.anchorAt, t1.receivedAt);

  // After t2 is folded the anchor snapshot/ids grow and t3 still joins (1m49s + 26s after t1).
  const amended = { ...t2, id: t1.id, receivedAt: t1.receivedAt, evidenceRefs: [...t2.evidenceRefs!, ...t1.evidenceRefs!] };
  const afterTwo: LedgerEvent[] = [
    ...first,
    { kind: 'request_received', at: t2.receivedAt!, request: t2 },
    { kind: 'merge', at: t2.receivedAt!, requestIds: [t1.id, t2.id], into: t1.id },
    { kind: 'request_received', at: t2.receivedAt!, request: amended },
    allocOf(t1.id, [t1.id, t2.id], { mergedFrom: [t2.id], revision: 2 }),
  ];
  const m3 = findDshBurst(t3, afterTwo);
  assert.equal(m3?.anchorId, t1.id);
  assert.deepEqual(m3?.requestIds, [t1.id, t2.id]);
  assert.equal(m3?.anchorRequest.summary, t2.summary);
  assert.deepEqual(m3?.anchorRequest.evidenceRefs, [t2.evidenceRefs![0], t1.evidenceRefs![0]]);
});

test('DSH burst window is 5 minutes measured from the first turn (not rolling)', () => {
  const t1 = dshOutcome(1, '2026-12-17T10:00:00.000Z');
  const base: LedgerEvent[] = [{ kind: 'request_received', at: t1.receivedAt!, request: t1 }, allocOf(t1.id)];
  const at = (ms: number) => new Date(Date.parse(t1.receivedAt!) + ms).toISOString();
  assert.equal(DSH_BURST_WINDOW_MS, 5 * 60_000);
  assert.equal(findDshBurst(dshOutcome(2, at(DSH_BURST_WINDOW_MS)), base)?.anchorId, t1.id);
  assert.equal(findDshBurst(dshOutcome(2, at(DSH_BURST_WINDOW_MS + 1)), base), null);

  const t4 = dshOutcome(4, at(DSH_BURST_WINDOW_MS - 1000));
  const amended = { ...t4, id: t1.id, receivedAt: t1.receivedAt };
  const folded: LedgerEvent[] = [
    ...base,
    { kind: 'request_received', at: t4.receivedAt!, request: t4 },
    { kind: 'merge', at: t4.receivedAt!, requestIds: [t1.id, t4.id], into: t1.id },
    { kind: 'request_received', at: t4.receivedAt!, request: amended },
    allocOf(t1.id, [t1.id, t4.id], { mergedFrom: [t4.id], revision: 2 }),
  ];
  // only 1s after the folded turn, but 6s past the anchor's 5 min window: must start a new request.
  assert.equal(findDshBurst(dshOutcome(5, at(DSH_BURST_WINDOW_MS + 5000)), folded), null);
});

test('DSH burst eligibility is strict: session, outcome turn_end, never approval/question/tool_call', () => {
  const t1 = dshOutcome(1, '2026-12-17T10:48:34.137Z');
  const base: LedgerEvent[] = [{ kind: 'request_received', at: t1.receivedAt!, request: t1 }, allocOf(t1.id)];
  assert.equal(findDshBurst(dshOutcome(2, '2026-12-17T10:49:00.000Z', 'session-b'), base), null);
  assert.equal(findDshBurst(dshOutcome(2, '2026-12-17T10:49:00.000Z', 'session-a', { class: 'decide', kind: 'decision', priority: 2 }), base), null);
  assert.equal(findDshBurst(dshOutcome(2, '2026-12-17T10:49:00.000Z', 'session-a', { class: 'signal', kind: 'error' }), base), null);
  assert.equal(findDshBurst(dshOutcome(2, '2026-12-17T10:49:00.000Z', 'session-a', { noMerge: true }), base), null);
  assert.equal(isDshOutcomeTurnEnd(t1), true);
  assert.equal(isDshOutcomeTurnEnd({ ...t1, class: 'decide' }), false);
  assert.equal(isDshOutcomeTurnEnd({ ...t1, kind: 'decision' }), false);
  assert.deepEqual(parseDshTurnEndId(t1.id), { sessionId: 'session-a', turn: '1' });
  assert.equal(parseDshTurnEndId('dsh:approval:abc'), null);
  assert.equal(parseDshTurnEndId('dsh:question:abc'), null);
  assert.equal(parseDshTurnEndId('dsh:session-a:tool:abc'), null);

  const approval: AttentionRequest = { id: 'dsh:approval:ap-1', source: 'dsh', summary: '批准 bash', class: 'decide', priority: 2, kind: 'decision', noMerge: true, sourceRef: { sessionId: 'session-a' }, provenance: 'agent_request', receivedAt: '2026-12-17T10:49:00.000Z' };
  const question: AttentionRequest = { id: 'dsh:question:q-1', source: 'dsh', summary: 'DSH 提问', class: 'decide', priority: 2, kind: 'decision', noMerge: true, sourceRef: { sessionId: 'session-a' }, provenance: 'agent_request', receivedAt: '2026-12-17T10:49:01.000Z' };
  assert.equal(findDshBurst(approval, base), null);
  assert.equal(findDshBurst(question, base), null);
  assert.equal(isDshOutcomeTurnEnd(approval), false);
  assert.equal(isDshOutcomeTurnEnd(question), false);
});

test('an intervening approval/question/blocked turn_end breaks the DSH burst chain', () => {
  const t1 = dshOutcome(1, '2026-12-17T10:48:34.137Z');
  const base: LedgerEvent[] = [{ kind: 'request_received', at: t1.receivedAt!, request: t1 }, allocOf(t1.id)];
  const later = dshOutcome(2, '2026-12-17T10:51:00.000Z');
  const approval: AttentionRequest = { id: 'dsh:approval:ap-1', source: 'dsh', summary: '批准 bash', class: 'decide', priority: 2, kind: 'decision', noMerge: true, sourceRef: { sessionId: 'session-a' }, provenance: 'agent_request', receivedAt: '2026-12-17T10:49:00.000Z' };
  const question: AttentionRequest = { ...approval, id: 'dsh:question:q-1', summary: 'DSH 提问', receivedAt: '2026-12-17T10:49:01.000Z' };
  const blocked = dshOutcome(2, '2026-12-17T10:49:02.000Z', 'session-a', { class: 'decide', kind: 'decision', priority: 2 });
  const withApproval: LedgerEvent[] = [...base, { kind: 'request_received', at: approval.receivedAt!, request: approval }, allocOf(approval.id, [approval.id], { priority: 2 })];
  const withQuestion: LedgerEvent[] = [...base, { kind: 'request_received', at: question.receivedAt!, request: question }, allocOf(question.id, [question.id], { priority: 2 })];
  const withBlocked: LedgerEvent[] = [...base, { kind: 'request_received', at: blocked.receivedAt!, request: blocked }, allocOf(blocked.id, [blocked.id], { priority: 2 })];
  assert.equal(findDshBurst(later, withApproval), null);
  assert.equal(findDshBurst(later, withQuestion), null);
  assert.equal(findDshBurst(later, withBlocked), null);
  // With no intervening request the same turn still folds.
  assert.equal(findDshBurst(later, base)?.anchorId, t1.id);
});

test('a user touch retires the DSH burst; window-arrival presentation does not', () => {
  const t1 = dshOutcome(1, '2026-12-17T10:48:34.137Z');
  const later = dshOutcome(2, '2026-12-17T10:50:00.000Z');
  const base: LedgerEvent[] = [{ kind: 'request_received', at: t1.receivedAt!, request: t1 }, allocOf(t1.id)];
  const presented: LedgerEvent[] = [...base, { kind: 'delivery', at: '2026-12-17T10:48:39.000Z', requestId: t1.id, form: 'now', windowArrival: true }, { kind: 'surfaced', at: '2026-12-17T10:48:39.000Z', requestId: t1.id }];
  assert.equal(findDshBurst(later, presented)?.anchorId, t1.id);
  const ignored: LedgerEvent[] = [...base, { kind: 'ignore', at: '2026-12-17T10:49:00.000Z', requestId: t1.id }];
  const acted: LedgerEvent[] = [...base, { kind: 'acted', at: '2026-12-17T10:49:00.000Z', requestId: t1.id, form: 'now' }];
  const deferred: LedgerEvent[] = [...base, { kind: 'defer', at: '2026-12-17T10:49:00.000Z', requestId: t1.id }];
  assert.equal(findDshBurst(later, ignored), null);
  assert.equal(findDshBurst(later, acted), null);
  assert.equal(findDshBurst(later, deferred), null);
});


test('findDuplicate never merges into an ignored or otherwise terminal anchor', () => {
  const ignored: LedgerEvent[] = [...events, { kind: 'ignore', at: '2026-12-17T08:02:42.115Z', requestId: 'r1' }];
  assert.equal(findDuplicate(r2, ignored), null);
  const deferred: LedgerEvent[] = [...events, { kind: 'defer', at: 't2', requestId: 'r1' }];
  assert.equal(findDuplicate(r2, deferred), null);
  const acted: LedgerEvent[] = [...events, { kind: 'acted', at: 't2', requestId: 'r1', form: 'now' }];
  assert.equal(findDuplicate(r2, acted), null);
  // the open anchor still dedupes as before
  assert.equal(findDuplicate(r2, events)?.requestId, 'r1');
});

test('findDuplicate skips a terminal anchor even when the matching receipt is an alias', () => {
  const alias: AttentionRequest = { ...r1, id: 'r1b' };
  const ev: LedgerEvent[] = [
    { kind: 'request_received', at: 't', request: r1 },
    { kind: 'request_received', at: 't', request: alias },
    { kind: 'allocation', at: 't', allocation: { requestIds: ['r1', 'r1b'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', priority: 1, visibility: 'listed', mergedFrom: ['r1b'], priorRefs: [], reason: 'x', decidedAt: 't' } },
    { kind: 'ignore', at: 't2', requestId: 'r1' },
  ];
  assert.equal(findDuplicate(r2, ev), null);
});

test('findDshBurst only extends acceptable outcome anchors (never/outOfScope/return are not swallowed)', () => {
  const t1 = dshOutcome(1, '2026-12-17T10:48:34.137Z');
  const t2 = dshOutcome(2, '2026-12-17T10:49:00.000Z');
  const withAlloc = (extra: Partial<Allocation>, request: AttentionRequest = t1): LedgerEvent[] => [
    { kind: 'request_received', at: request.receivedAt!, request },
    allocOf(request.id, [request.id], extra),
  ];
  assert.equal(findDshBurst(t2, withAlloc({}))?.anchorId, t1.id);
  assert.equal(findDshBurst(t2, withAlloc({ disposition: 'reject', visibility: 'absorbed', form: 'defer', reason: 'matches never (human boundary)' })), null);
  assert.equal(findDshBurst(t2, withAlloc({ disposition: 'return', visibility: 'absorbed', form: 'defer', reason: 'escape: analysis' })), null);
  assert.equal(findDshBurst(t2, withAlloc({ disposition: 'absorb', visibility: 'listed', form: 'batch', reason: 'matches outOfScope' })), null);
  assert.equal(findDshBurst(t2, withAlloc({ disposition: 'absorb', visibility: 'absorbed', form: 'defer', reason: 'escape: status' })), null);
  assert.equal(findDshBurst(t2, withAlloc({ disposition: 'absorb', visibility: 'absorbed', form: 'defer', reason: 'outcome absorbed' }))?.anchorId, t1.id);
  // Frame boundary check on the current anchor snapshot (covers accept allocations for outOfScope/never matches).
  const frame = { never: ['secret'], outOfScope: ['广告'] } as any;
  const matched = dshOutcome(1, '2026-12-17T10:48:34.137Z', 'session-a', { summary: '广告测试 step 1' });
  const t2b = dshOutcome(2, '2026-12-17T10:49:00.000Z');
  assert.ok(findDshBurst(t2b, withAlloc({}, matched)), 'without a frame the accept allocation is eligible');
  assert.equal(findDshBurst(t2b, withAlloc({}, matched), { frame }), null);
  const incomingMatched = dshOutcome(2, '2026-12-17T10:49:00.000Z', 'session-a', { summary: '广告测试 step 2' });
  assert.equal(findDshBurst(incomingMatched, withAlloc({}), { frame }), null, 'incoming boundary-matching content is not folded');
  assert.ok(findDshBurst(incomingMatched, withAlloc({})));
  assert.equal(findDshBurst(t2, withAlloc({ reason: 'outcome absorbed | DSH burst coalesce', disposition: 'absorb', visibility: 'absorbed', form: 'defer' }))?.anchorId, t1.id);
});

test('findDshBurst never coalesces missing/unknown session ids', () => {
  const t1 = dshOutcome(1, '2026-12-17T10:48:34.137Z', 'unknown');
  const t2 = dshOutcome(2, '2026-12-17T10:49:00.000Z', 'unknown');
  const ev: LedgerEvent[] = [{ kind: 'request_received', at: t1.receivedAt!, request: t1 }, allocOf(t1.id)];
  assert.equal(findDshBurst(t2, ev), null);
  assert.equal(isDshOutcomeTurnEnd(t1), true);
});
