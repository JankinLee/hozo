import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from './ledger.js';
import { calibrationHolds, deriveMemories, memoryIdFor, recallForRequest, renderCalibrationNotes, renderMemoryEvidence } from './autonomy-memory.js';
import { appendAllocationWithCalibration, recordMemoryExposure, resolveAutonomyContext, semanticLedgerFingerprint } from './autonomy-decision.js';
import type { Allocation, AttentionRequest, Frame, LedgerEvent } from './core/types.js';

const frame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: ['never-match'], notManaged: [], windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep' }], priorityRules: [], raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-06'] } };
const now = new Date('2026-12-10T02:00:00.000Z');

function req(id: string, extra: Partial<AttentionRequest> = {}): AttentionRequest {
  return { id, source: 'claude', summary: '同类请求 ' + id, class: 'signal', priority: 1, kind: 'task', ...extra };
}
function alloc(id: string, at: string, extra: Partial<Allocation> = {}): Allocation {
  return { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: at, ...extra };
}
function event(request: AttentionRequest, at: string): LedgerEvent { return { kind: 'request_received', at, request }; }
function allocationEvent(allocation: Allocation, at: string): LedgerEvent { return { kind: 'allocation', at, allocation }; }

function ignoredPair(): LedgerEvent[] {
  const events: LedgerEvent[] = [];
  for (const [id, at] of [['r1', '2026-12-10T00:01:00.000Z'], ['r2', '2026-12-10T00:02:00.000Z']] as const) {
    const request = req(id);
    events.push(event(request, at));
    events.push(allocationEvent(alloc(id, at), at));
    events.push({ kind: 'ignore', at, requestId: id });
  }
  return events;
}

test('timing later needs two distinct requests, then recall/render as evidence without request ids', () => {
  const one = ignoredPair().slice(0, 3);
  assert.equal(deriveMemories(one, now).find(m => m.topic === 'timing')?.status ?? 'missing', 'candidate', 'one request alone does not admit a memory');
  const events = ignoredPair();
  const memories = deriveMemories(events, now);
  const later = memories.find(m => m.topic === 'timing' && m.claim.topic === 'timing' && m.claim.direction === 'later');
  assert.ok(later, 'later timing memory exists');
  assert.equal(later.status, 'active');
  assert.equal(later.support.length, 2);
  assert.equal(later.support.every(ref => ref.signal === 'ignore'), true);
  const recalled = recallForRequest({ request: req('r3'), events, memories, now, frame });
  assert.equal(recalled.length, 1);
  assert.equal(recalled[0].id, later.id);
  const block = renderMemoryEvidence(recalled, 600);
  assert.ok(block.length <= 600);
  assert.match(block, /不是事实/);
  assert.match(block, /不是规则/);
  assert.ok(block.includes(later.id));
  assert.ok(!block.includes('r1'));
  assert.deepEqual(recallForRequest({ request: req('r4', { irreversible: true }), events, memories, now, frame }), []);
});

test('contra makes timing contested and TTL makes it dormant', () => {
  const events = ignoredPair();
  events.push(event(req('r3'), '2026-12-10T00:03:00.000Z'));
  const deferred = alloc('r3', '2026-12-10T00:03:00.000Z', { form: 'defer', visibility: 'listed' });
  events.push(allocationEvent(deferred, '2026-12-10T00:03:00.000Z'));
  events.push(allocationEvent({ ...deferred, pulledNow: true, revision: 2, decidedAt: '2026-12-10T00:04:00.000Z' }, '2026-12-10T00:04:00.000Z'));
  const later = deriveMemories(events, now).find(m => m.topic === 'timing' && m.claim.topic === 'timing' && m.claim.direction === 'later')!;
  assert.equal(later.status, 'contested');
  assert.ok(later.contra.length >= 1);
  assert.equal(recallForRequest({ request: req('r5'), events, memories: [later], now, frame }).length, 0);
  const expired = deriveMemories(events, new Date('2027-01-20T00:00:00.000Z')).find(m => m.id === later.id)!;
  assert.equal(expired.status, 'dormant');
});

test('latest-wins: pull_now -> unpull leaves only the unpull observation', () => {
  const events: LedgerEvent[] = [];
  const r = req('u1');
  events.push(event(r, '2026-12-10T00:01:00.000Z'));
  const deferred = alloc('u1', '2026-12-10T00:01:00.000Z', { form: 'defer', visibility: 'listed' });
  events.push(allocationEvent(deferred, '2026-12-10T00:01:00.000Z'));
  events.push(allocationEvent({ ...deferred, pulledNow: true, revision: 2, decidedAt: '2026-12-10T00:02:00.000Z' }, '2026-12-10T00:02:00.000Z'));
  events.push({ kind: 'unpull', at: '2026-12-10T00:03:00.000Z', requestId: 'u1' });
  const memories = deriveMemories(events, now);
  assert.equal(memories.some(m => m.support.some(ref => ref.requestId === 'u1' && ref.signal === 'pull_now')), false);
  const later = memories.find(m => m.support.some(ref => ref.requestId === 'u1' && ref.signal === 'unpull'));
  assert.ok(later);
  assert.equal(later.support[0].stance, 'support');
});

test('DSH question choice_differed is learned although the question is urgent-deadline', () => {
  const events: LedgerEvent[] = [];
  for (const id of ['q1', 'q2']) {
    const q = req(id, { class: 'decide', kind: 'decision', deadline: '2026-12-10T02:01:00.000Z', summary: 'question ' + id });
    events.push(event(q, '2026-12-10T01:59:00.000Z'));
    events.push(allocationEvent(alloc(id, '2026-12-10T01:59:00.000Z', { form: 'now' }), '2026-12-10T01:59:00.000Z'));
    events.push({ kind: 'resolution', at: '2026-12-10T01:59:30.000Z', resolution: { id: 'res-' + id, requestId: id, verb: 'answer', by: 'user', capability: 'dsh.question', status: 'succeeded', attempt: 1, idempotencyKey: 'k-' + id, at: '2026-12-10T01:59:30.000Z', choice: { questionCount: 1, customCount: 0, choiceDiffered: true } } });
  }
  const memories = deriveMemories(events, now);
  const choice = memories.find(m => m.topic === 'prepare' && m.claim.topic === 'prepare' && m.claim.signal === 'choice_differed');
  assert.ok(choice);
  assert.equal(choice.status, 'active');
  const recalled = recallForRequest({ request: req('q3', { class: 'decide', kind: 'decision', deadline: '2026-12-10T02:01:00.000Z' }), events, memories, now, frame });
  assert.ok(recalled.some(m => m.id === choice.id), 'prepare memory is not excluded for urgent requests');
});

test('prepare edited memory needs two distinct acted.edited requests', () => {
  const events: LedgerEvent[] = [];
  for (const id of ['e1', 'e2']) {
    events.push(event(req(id), '2026-12-10T00:01:00.000Z'));
    events.push(allocationEvent(alloc(id, '2026-12-10T00:01:00.000Z'), '2026-12-10T00:01:00.000Z'));
    events.push({ kind: 'acted', at: '2026-12-10T00:02:00.000Z', requestId: id, form: 'now', edited: true });
  }
  const memories = deriveMemories(events, now);
  const edited = memories.find(m => m.topic === 'prepare' && m.claim.topic === 'prepare' && m.claim.signal === 'edited');
  assert.equal(edited?.status, 'active');
  assert.equal(edited?.support.length, 2);
});

test('exposure guard: exposed request support is marked selfExposed and does not renew TTL', () => {
  const events = ignoredPair();
  const initial = deriveMemories(events, now);
  const later = initial.find(m => m.topic === 'timing' && m.claim.topic === 'timing' && m.claim.direction === 'later')!;
  const expiresBefore = later.expiresAt;
  events.push(event(req('r6'), '2026-12-10T01:00:00.000Z'));
  events.push(allocationEvent(alloc('r6', '2026-12-10T01:00:00.000Z'), '2026-12-10T01:00:00.000Z'));
  events.push({ kind: 'memory_exposure', at: '2026-12-10T01:00:01.000Z', requestId: 'r6', stage: 'judge', memoryIds: [later.id] });
  events.push({ kind: 'ignore', at: '2026-12-10T01:00:02.000Z', requestId: 'r6' });
  const after = deriveMemories(events, now).find(m => m.id === later.id)!;
  assert.equal(after.support.length, 3);
  assert.equal(after.support.filter(ref => ref.selfExposed === true).length, 1);
  assert.equal(after.expiresAt, expiresBefore);
  assert.equal(after.status, 'active');
  // A non-exposed request remains independent.
  events.push(event(req('r7'), '2026-12-10T01:01:00.000Z'));
  events.push(allocationEvent(alloc('r7', '2026-12-10T01:01:00.000Z'), '2026-12-10T01:01:00.000Z'));
  events.push({ kind: 'ignore', at: '2026-12-10T01:01:02.000Z', requestId: 'r7' });
  const after2 = deriveMemories(events, now).find(m => m.id === later.id)!;
  assert.ok(after2.expiresAt > expiresBefore);
  assert.equal(after2.support.filter(ref => ref.selfExposed === true).length, 1);
});

test('autonomy hold: one direct contradiction holds only the same source/class/kind; unpull cancels', () => {
  function contradictionEvents(id: string, cls: 'outcome' | 'signal'): LedgerEvent[] {
    const r = req(id, { class: cls, kind: 'error' });
    const absorbed = alloc(id, '2026-12-10T00:01:00.000Z', {
      disposition: 'absorb', form: 'defer', visibility: 'absorbed', release: 'self_heal',
      autonomy: { level: 2, capability: 'low_risk_decide', allowed: true },
    });
    return [
      event(r, '2026-12-10T00:01:00.000Z'),
      allocationEvent(absorbed, '2026-12-10T00:01:00.000Z'),
      allocationEvent({ ...absorbed, pulledNow: true, disposition: 'accept', form: 'now', visibility: 'surfaced', release: 'wait', revision: 2, decidedAt: '2026-12-10T00:02:00.000Z' }, '2026-12-10T00:02:00.000Z'),
    ];
  }
  const events = contradictionEvents('a1', 'outcome');
  const memories = deriveMemories(events, now);
  const hold = memories.find(m => m.topic === 'autonomy');
  assert.ok(hold);
  assert.equal(hold.status, 'active');
  assert.deepEqual(hold.scope, { source: 'claude', class: 'outcome', kind: 'error' });
  const same = req('a2', { class: 'outcome', kind: 'error' });
  const other = req('a3', { class: 'signal', kind: 'error' });
  assert.equal(calibrationHolds({ request: same, memories, now }).length, 1);
  assert.equal(calibrationHolds({ request: other, memories, now }).length, 0);
  assert.match(renderCalibrationNotes(calibrationHolds({ request: same, memories, now })), /不是建议/);
  // unpull after pull cancels the contradiction
  const cancelled = [...contradictionEvents('a4', 'outcome'), { kind: 'unpull', at: '2026-12-10T00:03:00.000Z', requestId: 'a4' } as LedgerEvent];
  assert.equal(deriveMemories(cancelled, now).some(m => m.topic === 'autonomy'), false);
});

test('resolveAutonomyContext respects memory/calibration env flags and hold notes only in hold mode', () => {
  const events = ignoredPair();
  const request = req('r9');
  const observe = resolveAutonomyContext({ request, events, now, frame, env: {} });
  assert.equal(observe.recalled.length, 1);
  assert.ok(observe.evidenceBlock.length > 0);
  assert.ok(observe.evidenceBlock.includes('不是事实'));
  assert.equal(observe.evidenceBlock.includes('校准事实'), false);
  const hold = resolveAutonomyContext({ request, events, now, frame, env: { HOZO_AUTONOMY_CALIBRATION: 'hold' } });
  assert.equal(hold.evidenceBlock.includes('校准事实'), false);
  const disabled = resolveAutonomyContext({ request, events, now, frame, env: { HOZO_ATTENTION_MEMORY: '0' } });
  assert.equal(disabled.recalled.length, 0);
  assert.equal(disabled.evidenceBlock, '');
});

test('appendAllocationWithCalibration writes one audit event per held capability; exposure/fingerprint neutral', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-mem-')), 'l.jsonl'));
  const allocation = alloc('r1', '2026-12-10T00:01:00.000Z');
  allocation.calibration = { held: ['low_risk_decide'], memoryIds: ['mem_x'] };
  appendAllocationWithCalibration(ledger, allocation, allocation.decidedAt, { HOZO_AUTONOMY_CALIBRATION: 'observe' });
  const holds = ledger.all().filter(e => e.kind === 'calibration_hold');
  assert.equal(holds.length, 1);
  assert.equal((holds[0] as any).capability, 'low_risk_decide');
  assert.match((holds[0] as any).reason, /observe/);
  const before = ledger.all();
  const f1 = semanticLedgerFingerprint(before);
  recordMemoryExposure(ledger, 'r1', 'judge', ['mem_x'], now);
  const f2 = semanticLedgerFingerprint(ledger.all());
  assert.equal(f2, f1, 'memory_exposure does not change the semantic allocation fingerprint');
  assert.notEqual(semanticLedgerFingerprint([...ledger.all(), { kind: 'ignore', at: '2026-12-10T00:05:00.000Z', requestId: 'r1' }]), f2);
});


test('choice_differed requires succeeded + user and dedupes submitted/succeeded by requestId', () => {
  const events: LedgerEvent[] = [];
  const deadline = '2026-12-10T02:01:00.000Z';
  for (const id of ['q1', 'q2', 'q3', 'q4']) {
    const q = req(id, { class: 'decide', kind: 'decision', deadline, summary: 'question ' + id });
    events.push(event(q, '2026-12-10T01:59:00.000Z'));
    events.push(allocationEvent(alloc(id, '2026-12-10T01:59:00.000Z'), '2026-12-10T01:59:00.000Z'));
  }
  const resolution = (id: string, status: 'submitted' | 'succeeded' | 'failed', by: 'user' | 'a_attn' | undefined, at: string, n: number): LedgerEvent => ({
    kind: 'resolution', at,
    resolution: { id: 'res-' + id + '-' + status + '-' + n, requestId: id, ...(by ? { by } : {}), capability: 'dsh.question', status, attempt: 1, idempotencyKey: 'k-' + id + '-' + status + '-' + n, at, choice: { questionCount: 1, customCount: 0, choiceDiffered: true } },
  });
  events.push(resolution('q1', 'submitted', 'user', '2026-12-10T01:59:10.000Z', 1));
  events.push(resolution('q1', 'succeeded', 'user', '2026-12-10T01:59:20.000Z', 2));
  events.push(resolution('q1', 'succeeded', 'user', '2026-12-10T01:59:25.000Z', 3)); // duplicate succeeded retry
  events.push(resolution('q2', 'succeeded', 'user', '2026-12-10T01:59:30.000Z', 4));
  events.push(resolution('q3', 'failed', 'user', '2026-12-10T01:59:40.000Z', 5)); // failed: not evidence
  events.push(resolution('q4', 'succeeded', 'a_attn', '2026-12-10T01:59:50.000Z', 6)); // not a user action
  const choice = deriveMemories(events, now).find(m => m.topic === 'prepare' && m.claim.topic === 'prepare' && m.claim.signal === 'choice_differed');
  assert.ok(choice);
  assert.equal(choice.status, 'active');
  assert.equal(choice.support.length, 2, 'one support per distinct request');
  assert.deepEqual([...new Set(choice.support.map(ref => ref.requestId))].sort(), ['q1', 'q2']);
});

test('missing class/kind never creates source-only memory', () => {
  const bare = { id: 'bare-1', source: 'claude', summary: 'x', priority: 1 } as unknown as AttentionRequest;
  const at = '2026-12-10T00:01:00.000Z';
  const events: LedgerEvent[] = [event(bare, at), allocationEvent(alloc('bare-1', at), at), { kind: 'ignore', at, requestId: 'bare-1' }];
  assert.equal(deriveMemories(events, now).length, 0);
  assert.equal(recallForRequest({ request: bare, events, memories: deriveMemories(events, now), now, frame }).length, 0);
});

test('hold-mode block stays <=600 chars including calibration notes and memoryIds include hold ids', () => {
  const events = ignoredPair();
  const r = req('h1');
  const absorbed = alloc('h1', '2026-12-10T00:30:00.000Z', { disposition: 'absorb', release: 'self_heal', form: 'batch', visibility: 'listed', autonomy: { level: 2, capability: 'self_heal', allowed: true } });
  events.push(event(r, '2026-12-10T00:30:00.000Z'));
  events.push(allocationEvent(absorbed, '2026-12-10T00:30:00.000Z'));
  events.push({ kind: 'acted', at: '2026-12-10T00:31:00.000Z', requestId: 'h1', form: 'now' });
  const ctx = resolveAutonomyContext({ request: req('r9'), events, now, frame, env: { HOZO_AUTONOMY_CALIBRATION: 'hold' } });
  assert.ok(ctx.evidenceBlock.length <= 600);
  assert.ok(ctx.evidenceBlock.includes('历史行为证据'));
  assert.ok(ctx.evidenceBlock.includes('校准事实'));
  const hold = deriveMemories(events, now).find(m => m.topic === 'autonomy');
  assert.ok(hold);
  assert.ok(ctx.memoryIds.includes(hold.id));
  assert.ok(ctx.recalled.some(m => ctx.memoryIds.includes(m.id)));
});
