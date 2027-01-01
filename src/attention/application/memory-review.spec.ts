import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deriveMemories } from './autonomy-memory.js';
import { listLearningProposals, proposeLearningFromMemory, reviewMemory, reviewMemoryIfDue, shouldReviewMemory, toLearningSignals } from './memory-review.js';
import { applyCutJLearning, learningAppliedEvent, learningApplyError, learningSupersedeEvents, learningUseSummary, startLearningOptimization } from './learning.js';
import { decideAllocation } from './autonomy-decision.js';
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot, LedgerEvent, LearningScope } from '../core/types.js';
const outcomeJudge: JudgeSnapshot = { class: 'outcome', priority: 1, kind: 'error', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'test llm outcome' };

process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-n3-review-'));

const frame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: ['never-match'], notManaged: [], windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep' }], priorityRules: [], raw: {} };
const holdFrame: Frame = { ...frame, raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-06'] }, autonomy: { level: 2 } };
const now = new Date('2026-12-17T00:00:00.000Z');

function req(id: string, extra: Partial<AttentionRequest> = {}): AttentionRequest {
  return { id, source: 'claude', summary: '同类请求 ' + id, class: 'signal', priority: 1, kind: 'task', ...extra };
}
function alloc(id: string, at: string, extra: Partial<Allocation> = {}): Allocation {
  return { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: at, ...extra };
}
function addIgnored(events: LedgerEvent[], id: string, at: string, signal: 'ignore' | 'defer' = 'ignore') {
  const r = req(id);
  events.push({ kind: 'request_received', at, request: r });
  events.push({ kind: 'allocation', at, allocation: alloc(id, at) });
  events.push(signal === 'ignore' ? { kind: 'ignore', at, requestId: id } : { kind: 'defer', at, requestId: id });
}
function pullAfterAbsorb(events: LedgerEvent[], id: string, at: string) {
  const r = req(id, { class: 'outcome', kind: 'error' });
  const v = '2026-12-10T00:01:00.000Z';
  const absorbed = alloc(id, v, { disposition: 'absorb', release: 'self_heal', form: 'defer', visibility: 'absorbed', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } });
  events.push({ kind: 'request_received', at: v, request: r });
  events.push({ kind: 'allocation', at: v, allocation: absorbed });
  events.push({ kind: 'allocation', at, allocation: { ...absorbed, pulledNow: true, disposition: 'accept', release: 'wait', form: 'now', visibility: 'surfaced', revision: 2, decidedAt: at } });
}

test('toLearningSignals filters mixed support per target/type (ignore+defer never leaks defer into should_not_show)', () => {
  const support: any[] = [
    { ref: 'ignore:r1', seq: 1, requestId: 'r1', at: '2026-12-10T00:00:00Z', via: 'ignore', signal: 'ignore', stance: 'support' },
    { ref: 'defer:r2', seq: 2, requestId: 'r2', at: '2026-12-10T00:01:00Z', via: 'defer', signal: 'defer', stance: 'support' },
    { ref: 'pull_now:r3', seq: 3, requestId: 'r3', at: '2026-12-10T00:02:00Z', via: 'allocation', signal: 'pull_now', stance: 'support' },
    { ref: 'resurface:r4', seq: 4, requestId: 'r4', at: '2026-12-10T00:03:00Z', via: 'resurface', signal: 'resurface', stance: 'support' },
  ];
  const memory = { support } as any;
  assert.deepEqual(toLearningSignals(memory, 'cutJ', 'should_not_show'), ['ignore']);
  assert.deepEqual(toLearningSignals(memory, 'cutJ', 'should_show'), ['pull_now']);
  assert.deepEqual(toLearningSignals(memory, 'window', 'wrong_time'), ['pull_now']);
  assert.deepEqual(toLearningSignals(memory, 'window', 'wrong_form'), []);
});

test('mixed ignore+defer yields an applicable should_not_show proposal (signals only ignore); hold suppresses should_show until ack', () => {
  const mixed: LedgerEvent[] = [];
  addIgnored(mixed, 'm1', '2026-12-10T00:01:00.000Z', 'ignore');
  addIgnored(mixed, 'm2', '2026-12-10T00:02:00.000Z', 'defer');
  const mixedMem = deriveMemories(mixed, now).find(m => m.topic === 'timing' && m.claim.topic === 'timing' && m.claim.direction === 'later')!;
  assert.ok(mixedMem.support.some(r => r.signal === 'ignore') && mixedMem.support.some(r => r.signal === 'defer'));
  const mixedResult = proposeLearningFromMemory(deriveMemories(mixed, now), mixed);
  const proposal = mixedResult.proposals.find(p => p.type === 'should_not_show')!;
  assert.ok(proposal);
  assert.deepEqual(proposal.signals, ['ignore']);
  assert.equal(learningApplyError(proposal), undefined);
  assert.deepEqual(proposal.scope, { class: 'signal', kind: 'task' });
  assert.equal(proposal.sources[0], 'claude');
  const listed = listLearningProposals(mixed, now);
  assert.ok(listed.some(p => p.id === proposal.id && p.origin === 'memory'));
  assert.equal(listed.some(p => p.origin === 'legacy' && p.type === 'should_not_show'), false, 'applicable memory proposal hides duplicate legacy');

  const pulled: LedgerEvent[] = [];
  pullAfterAbsorb(pulled, 'a1', '2026-12-10T00:02:00.000Z');
  pullAfterAbsorb(pulled, 'a2', '2026-12-10T00:03:00.000Z');
  const pre = deriveMemories(pulled, now);
  const hold = pre.find(m => m.topic === 'autonomy')!;
  assert.ok(hold);
  const holdCtx = { frame: holdFrame, env: { HOZO_AUTONOMY_CALIBRATION: 'hold' } };
  const suppressed = proposeLearningFromMemory(pre, pulled, holdCtx);
  assert.equal(suppressed.proposals.some(p => p.type === 'should_show'), false);
  assert.equal(suppressed.suppressed.length, 1);
  assert.equal(suppressed.suppressed[0].holdMemoryId, hold.id);
  assert.equal(listLearningProposals(pulled, now, holdCtx).some(p => p.type === 'should_show'), false);
  // N4 P1-1: default observe does not actually hold, so the should_show proposal must stay available
  assert.ok(proposeLearningFromMemory(pre, pulled).proposals.some(p => p.type === 'should_show'));
  assert.ok(listLearningProposals(pulled, now).some(p => (p as any).origin === 'memory' && p.type === 'should_show'));

  const afterAck: LedgerEvent[] = [...pulled, { kind: 'memory_feedback', at: '2026-12-16T00:00:00.000Z', memoryId: hold.id, action: 'ack', by: 'user' }];
  const post = deriveMemories(afterAck, now);
  assert.notEqual(post.find(m => m.id === hold.id)!.status, 'active');
  const after = proposeLearningFromMemory(post, afterAck, holdCtx);
  const shouldShow = after.proposals.find(p => p.type === 'should_show')!;
  assert.ok(shouldShow);
  assert.deepEqual(shouldShow.signals, ['pull_now']);
  assert.equal(learningApplyError(shouldShow), undefined);
  assert.equal(after.suppressed.length, 0);
  const listedAfter = listLearningProposals(afterAck, now, holdCtx);
  assert.ok(listedAfter.some(p => p.id === shouldShow.id && p.origin === 'memory'));
  assert.equal(listedAfter.some(p => p.origin === 'legacy' && p.type === 'should_show'), false, 'legacy should_show is permanently dropped');
});

test('N4 P1-1: should_show suppression requires hold mode AND an effective frame capability', () => {
  const pulled: LedgerEvent[] = [];
  pullAfterAbsorb(pulled, 'h1', '2026-12-10T00:02:00.000Z');
  pullAfterAbsorb(pulled, 'h2', '2026-12-10T00:03:00.000Z');
  const pre = deriveMemories(pulled, now);
  const ctx = (mode: string | undefined, f: Frame = holdFrame, extra: NodeJS.ProcessEnv = {}) => ({
    frame: f,
    env: { ...(mode ? { HOZO_AUTONOMY_CALIBRATION: mode } : {}), ...extra },
  });
  for (const [label, c] of [
    ['observe', ctx('observe')],
    ['off', ctx('off')],
  ] as const) {
    const r = proposeLearningFromMemory(pre, pulled, c);
    assert.ok(r.proposals.some(p => p.type === 'should_show'), label + ': must not suppress');
    assert.equal(r.suppressed.length, 0, label + ': no suppression record');
    assert.ok(listLearningProposals(pulled, now, c).some(p => (p as any).origin === 'memory' && p.type === 'should_show'), label + ': list must offer should_show');
  }
  // 2026-12-17 owner decision: calibration defaults to hold, so the same memories now suppress by default.
  const defaulted = proposeLearningFromMemory(pre, pulled, ctx(undefined));
  assert.equal(defaulted.proposals.some(p => p.type === 'should_show'), false, 'default hold + effective frame suppresses');
  assert.equal(defaulted.suppressed.length, 1, 'default hold records a suppression');
  const held = proposeLearningFromMemory(pre, pulled, ctx('hold'));
  assert.equal(held.proposals.some(p => p.type === 'should_show'), false, 'hold mode + effective frame suppresses');
  assert.equal(held.suppressed.length, 1);
  assert.equal(listLearningProposals(pulled, now, ctx('hold')).some(p => p.type === 'should_show'), false);
  const level1: Frame = { ...holdFrame, autonomy: { level: 1 } };
  const noPolicy: Frame = { ...holdFrame, raw: {} };
  for (const [label, f] of [['level 1 frame', level1], ['policy missing', noPolicy]] as const) {
    const r = proposeLearningFromMemory(pre, pulled, ctx('hold', f));
    assert.ok(r.proposals.some(p => p.type === 'should_show'), label + ': ineffective hold must not suppress');
    assert.equal(r.suppressed.length, 0, label);
  }
  const disabled = proposeLearningFromMemory(pre, pulled, { frame: holdFrame, env: { HOZO_AUTONOMY_CALIBRATION: 'hold', HOZO_ATTENTION_MEMORY: '0' } });
  assert.ok(disabled.proposals.some(p => p.type === 'should_show'), 'memory disabled means the hold is not applied');
});

test('N4 P1-1: explicit observe lists should_show after pulls and confirming it promotes the next absorb (default hold suppresses)', () => {
  const evs: LedgerEvent[] = [];
  pullAfterAbsorb(evs, 'obs1', '2026-12-10T00:02:00.000Z');
  pullAfterAbsorb(evs, 'obs2', '2026-12-10T00:03:00.000Z');
  assert.equal(listLearningProposals(evs, now, { frame: holdFrame }).some(p => (p as any).origin === 'memory' && p.type === 'should_show'), false, 'default hold suppresses the pull-now learning');
  const proposal = listLearningProposals(evs, now, { frame: holdFrame, env: { HOZO_AUTONOMY_CALIBRATION: 'observe' } }).find(p => (p as any).origin === 'memory' && p.type === 'should_show');
  assert.ok(proposal, 'explicit observe must offer the pull-now learning');
  const rec = startLearningOptimization(proposal!, { events: evs, frame: holdFrame, now, days: 7 });
  const applied = learningAppliedEvent(rec, proposal!, now);
  const decision = decideAllocation({ request: req('obs-next', { class: 'outcome', kind: 'error', rootCause: 'root' }), frame: holdFrame, events: [...evs, applied], now, judged: outcomeJudge, env: { HOZO_AUTONOMY_CALIBRATION: 'observe' } });
  assert.equal(decision.allocation.disposition, 'accept');
  assert.equal(decision.allocation.form, 'now');
  assert.equal(decision.allocation.visibility, 'surfaced');
  assert.equal(decision.allocation.learningOptimizationId, rec.id);
});

test('shouldReviewMemory triggers on first run, 24h, or 10 decisive actions; reviewMemory is deterministic and cache is non-authoritative', () => {
  const evs: LedgerEvent[] = [];
  addIgnored(evs, 's1', '2026-12-16T00:01:00.000Z');
  addIgnored(evs, 's2', '2026-12-16T00:02:00.000Z');
  assert.equal(shouldReviewMemory({ events: evs, now }), true, 'no lastReviewAt -> first review');
  assert.equal(shouldReviewMemory({ events: evs, now, lastReviewAt: '2026-12-16T23:00:00.000Z' }), false);
  assert.equal(shouldReviewMemory({ events: evs, now, lastReviewAt: '2026-12-15T23:00:00.000Z' }), true);
  const many = [...evs];
  for (let i = 0; i < 10; i++) many.push({ kind: 'ignore', at: '2026-12-16T23:30:00.000Z', requestId: 'x' + i });
  assert.equal(shouldReviewMemory({ events: many, now, lastReviewAt: '2026-12-16T23:00:00.000Z' }), true, '10 decisive actions trigger');
  const r1 = reviewMemory(evs, now);
  const r2 = reviewMemory(evs, now);
  assert.deepEqual(r1, r2, 'same input -> same output');
  assert.ok(r1.admitted.includes(deriveMemories(evs, now).find(m => m.topic === 'timing')!.id));
  assert.deepEqual(r1.learningProposals, listLearningProposals(evs, now));
  assert.equal(typeof r1.inputDigest, 'string');
  const cachePath = join(mkdtempSync(join(tmpdir(), 'hozo-n3-review-cache-')), 'review.json');
  const due = reviewMemoryIfDue(evs, now, cachePath);
  assert.ok(due);
  assert.equal(reviewMemoryIfDue(evs, now, cachePath), undefined, 'cache records lastReviewAt');
  assert.ok(reviewMemoryIfDue(evs, new Date(now.getTime() + 24 * 3600 * 1000), cachePath), '24h later due again');
});

test('scoped learning applies only to matching effective features; scoped supersession leaves other scopes active', () => {
  const at = '2026-12-10T00:00:00.000Z';
  const expiry = '2026-12-20T00:00:00.000Z';
  const applied: LedgerEvent = { kind: 'learning_applied', at, optimizationId: 'opt-A', proposalId: 'pA', target: 'cutJ', cutType: 'should_not_show', source: 's', expiresAt: expiry, scope: { class: 'signal', kind: 'task' } };
  const base = alloc('x', at, { priority: 1 });
  const matching = { ...base }; applyCutJLearning(matching, [applied], 's', { class: 'signal', kind: 'task' });
  assert.equal(matching.form, 'batch');
  assert.equal(matching.learningOptimizationId, 'opt-A');
  const otherClass = { ...base }; applyCutJLearning(otherClass, [applied], 's', { class: 'decide', kind: 'task' });
  assert.equal(otherClass.form, 'now', 'different class is untouched');
  const noRequest = { ...base }; applyCutJLearning(noRequest, [applied], 's');
  assert.equal(noRequest.form, 'now', 'scoped learning is fail-safe without request features');
  const scope: LearningScope = { class: 'signal', kind: 'task' };
  const summary = learningUseSummary([applied, { ...applied, optimizationId: 'opt-B', scope: { class: 'decide', kind: 'task' } }, { kind: 'allocation', at, allocation: matching }]);
  assert.deepEqual(summary.find(e => e.optimizationId === 'opt-A')?.scope, scope);
  assert.equal(summary.find(e => e.optimizationId === 'opt-A')?.uses, 1);

  const proposalA = { id: 'pA2', target: 'cutJ' as const, type: 'should_not_show' as const, sources: ['s'], signals: ['ignore' as const], confidence: 'medium' as const, count: 2, regretIds: [], suggestedChange: 'x', requiresHumanConfirm: true as const, scope };
  const proposalB = { ...proposalA, id: 'pB2', scope: { class: 'decide', kind: 'task' } as LearningScope };
  const recA = startLearningOptimization(proposalA, { events: [], frame, now, days: 1 });
  const recB = startLearningOptimization(proposalB, { events: [], frame, now, days: 1 });
  const evA = learningAppliedEvent(recA, proposalA, now);
  const evB = learningAppliedEvent(recB, proposalB, now);
  assert.deepEqual(evA.scope, scope);
  assert.deepEqual(evB.scope, proposalB.scope);
  const appliedEvents = [evA, evB];
  const superseded = learningSupersedeEvents(appliedEvents, proposalA, now);
  assert.equal(superseded.length, 1, 'only same target+source+scope revokes');
  assert.equal(superseded[0].optimizationId, recA.id);
  assert.equal(learningSupersedeEvents(appliedEvents, { ...proposalA, scope: undefined } as any, now).length, 0, 'legacy wildcard proposal does not revoke scoped learning');
});