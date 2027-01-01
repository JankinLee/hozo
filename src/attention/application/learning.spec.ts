import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { applyCutJLearning, applyWindowLearning, inferActionRegrets, learningAppliedEvent, learningApplyError, learningExpiresAt, learningRevocationEvent, learningUseSummary, proposeLearningChanges, startLearningOptimization, summarizeLearning, verifyLearningOptimization } from './learning.js';
import type { Allocation, AttentionRequest, LedgerEvent, RegretKind } from '../core/types.js';
import { ingestRequest } from './ingest.js';
import { buildReport } from '../core/report.js';

function a(id: string, at: string, extra: Partial<Allocation> = {}): Allocation {
  return { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], decidedAt: at, reason: 'x', ...extra };
}
const at = (n: number) => new Date(Date.UTC(2026, 11, 15, 0, 0, n)).toISOString();

test('E3: pulled-now after an absorb implies cutJ withheld (should_show), not a delivery-time regret', () => {
  const base = a('r1', at(1), { disposition: 'absorb', visibility: 'absorbed', policyRef: 'P-ATTN-02', cutRef: 'cut:r1:1' });
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: at(1), allocation: base },
    { kind: 'allocation', at: at(2), allocation: a('r1', at(2), { disposition: 'accept', form: 'now', visibility: 'surfaced', pulledNow: true }) },
  ];
  const r = inferActionRegrets(events);
  assert.equal(r.length, 1);
  assert.equal(r[0].signal, 'pull_now');
  assert.equal(r[0].type, 'should_show');
  assert.equal(r[0].cut, 'cutJ');
  assert.equal(r[0].policyId, 'P-ATTN-02');
  assert.equal(r[0].cutRef, 'cut:r1:1');
  assert.equal(summarizeLearning(r).byCut.cutJ, 1);
});

test('E3: pulling a deferred accept is a window regret; defer is only a low-confidence candidate', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: at(1), allocation: a('r2', at(1), { form: 'defer', visibility: 'listed' }) },
    { kind: 'allocation', at: at(2), allocation: a('r2', at(2), { form: 'now', visibility: 'surfaced', pulledNow: true }) },
    { kind: 'allocation', at: at(1), allocation: a('r3', at(1)) },
    { kind: 'defer', at: at(2), requestId: 'r3' },
  ];
  const r = inferActionRegrets(events);
  const pull = r.find(x => x.requestId === 'r2')!;
  assert.deepEqual([pull.type, pull.cut], ['wrong_time', 'window']);
  assert.equal(pull.policyId, undefined);
  const defer = r.find(x => x.signal === 'defer')!;
  assert.equal(defer.confidence, 'low');
  assert.deepEqual([defer.type, defer.cut], ['wrong_time', 'window']);
});

test('E3: edited implies wrong_form/cutJ; override alone is not a time regret', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: at(1), allocation: a('r4', at(1), { policyRef: 'P-ATTN-03' }) },
    { kind: 'acted', at: at(2), requestId: 'r4', form: 'now', edited: true },
    { kind: 'allocation', at: at(1), allocation: a('r5', at(1)) },
    { kind: 'acted', at: at(2), requestId: 'r5', form: 'now', override: true },
  ];
  const r = inferActionRegrets(events);
  assert.equal(r.length, 1);
  assert.deepEqual([r[0].signal, r[0].type, r[0].cut], ['edited', 'wrong_form', 'cutJ']);
  assert.equal(r[0].policyId, undefined);
  assert.equal(r.some(x => x.signal === 'override' as any), false);
});

test('E3: unpull is inferred only when the allocation restores the pre-pull plan; rejudge does not fake it', () => {
  const base = a('r6', at(1), { disposition: 'absorb', visibility: 'absorbed', cutRef: 'cut:r6:1' });
  const pulled = a('r6', at(2), { ...base, disposition: 'accept', form: 'now', visibility: 'surfaced', pulledNow: true, revision: 2 });
  const restored = a('r6', at(3), { ...base, revision: 3 });
  const undone = inferActionRegrets([
    { kind: 'allocation', at: at(1), allocation: base },
    { kind: 'allocation', at: at(2), allocation: pulled },
    { kind: 'allocation', at: at(3), allocation: restored },
    { kind: 'unpull', at: at(4), requestId: 'r6' },
  ]);
  const u = undone.find(x => x.signal === 'unpull')!;
  assert.equal(u.type, 'wrong_time');
  assert.equal(u.cut, 'window');
  assert.equal(u.cutRef, 'cut:r6:1');
  const rejudged = inferActionRegrets([
    { kind: 'allocation', at: at(1), allocation: base },
    { kind: 'allocation', at: at(2), allocation: pulled },
    { kind: 'allocation', at: at(3), allocation: restored },
  ]);
  assert.equal(rejudged.some(x => x.signal === 'unpull'), false);
});

test('E3: defer attributes to the allocation before it in ledger order, even when an ISO string with offset looks later', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: '2026-12-15T08:00:00+08:00', allocation: a('r7', '2026-12-15T08:00:00+08:00', { cutRef: 'cut:prior' }) },
    { kind: 'defer', at: '2026-12-15T00:30:00Z', requestId: 'r7' },
    { kind: 'allocation', at: '2026-12-15T01:00:00Z', allocation: a('r7', '2026-12-15T01:00:00Z', { cutRef: 'cut:future' }) },
  ];
  const r = inferActionRegrets(events).find(x => x.signal === 'defer')!;
  assert.equal(r.cutRef, 'cut:prior');
});

test('E3.b: regrets group into reviewable proposals with cut/policy target, never auto-applied', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: at(1), allocation: a('r8', at(1), { disposition: 'absorb', visibility: 'absorbed', policyRef: 'P-ATTN-02' }) },
    { kind: 'allocation', at: at(2), allocation: a('r8', at(2), { disposition: 'accept', form: 'now', visibility: 'surfaced', pulledNow: true }) },
    { kind: 'allocation', at: at(1), allocation: a('r9', at(1)) },
    { kind: 'defer', at: at(2), requestId: 'r9' },
  ];
  const proposals = proposeLearningChanges(inferActionRegrets(events));
  assert.equal(proposals.length, 2);
  assert.ok(proposals.every(p => p.requiresHumanConfirm === true));
  const cut = proposals.find(p => p.target === 'cutJ')!;
  assert.equal(cut.policyId, 'P-ATTN-02');
  assert.equal(cut.type, 'should_show');
  assert.equal(cut.count, 1);
  const win = proposals.find(p => p.target === 'window')!;
  assert.equal(win.type, 'wrong_time');
});

test('E3.b: mixed-signal proposals are order-independent, list all signals and carry the lowest confidence', () => {
  const regs = [
    { id: 'inferred:defer:r10', requestId: 'r10', at: at(2), signal: 'defer' as const, type: 'wrong_time' as const, cut: 'window' as const, confidence: 'low' as const, evidence: [] },
    { id: 'inferred:pull_now:r10', requestId: 'r10', at: at(3), signal: 'pull_now' as const, type: 'wrong_time' as const, cut: 'window' as const, confidence: 'medium' as const, evidence: [] },
  ];
  const a = proposeLearningChanges(regs);
  const b = proposeLearningChanges([...regs].reverse());
  assert.equal(a.length, 1);
  assert.deepEqual(a[0].signals, ['defer', 'pull_now']);
  assert.equal(a[0].confidence, 'low');
  assert.equal(a[0].count, 2);
  assert.equal(a[0].suggestedChange, b[0].suggestedChange);
  assert.match(a[0].suggestedChange, /may indicate/);
  assert.match(a[0].suggestedChange, /defer \+ pull_now/);
});

test('E3.b: wrong_form proposals also list every signal and their lowest confidence, order-independently', () => {
  const regs = [
    { id: 'inferred:defer:r11', requestId: 'r11', at: at(2), signal: 'defer' as const, type: 'wrong_form' as const, cut: 'cutJ' as const, confidence: 'low' as const, evidence: [] },
    { id: 'inferred:edited:r11', requestId: 'r11', at: at(3), signal: 'edited' as const, type: 'wrong_form' as const, cut: 'cutJ' as const, confidence: 'high' as const, evidence: [] },
  ];
  const a = proposeLearningChanges(regs);
  const b = proposeLearningChanges([...regs].reverse());
  assert.equal(a.length, 1);
  assert.deepEqual(a[0].signals, ['defer', 'edited']);
  assert.equal(a[0].confidence, 'low');
  assert.match(a[0].suggestedChange, /signals: defer \+ edited/);
  assert.equal(a[0].suggestedChange, b[0].suggestedChange);
});

test('E3.b: a confirmed proposal becomes a baseline and a later supporting attention outcome verifies it', () => {
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-learn-opt-'));
  try {
    const frame: any = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const ledger = new Ledger(join(process.env.HOZO_ATTENTION_DIR!, 'l.jsonl'));
    const proposal = proposeLearningChanges([{ id: 'inferred:defer:r12', requestId: 'r12', at: at(2), signal: 'defer', type: 'wrong_time', cut: 'window', source: 'test', confidence: 'low', evidence: [] }])[0];
    const before = startLearningOptimization(proposal, { events: ledger.all(), frame, now: new Date('2026-12-15T00:00:00Z'), days: 7 });
    assert.equal(before.status, 'baseline');
    assert.equal(before.before.received, 0);
    const expiresAt = learningExpiresAt(before);
    assert.equal(expiresAt, '2026-12-22T00:00:00.000Z');
    ledger.append({ kind: 'request_received', at: '2026-12-15T00:01:00Z', request: { id: 'r12', source: 'test', summary: 'x', class: 'signal', priority: 1 } });
    assert.throws(() => verifyLearningOptimization(before.id, { events: ledger.all(), frame, now: new Date('2026-12-15T00:03:00Z') }), /no applied allocation change observed/);
    ledger.append({ kind: 'learning_applied', at: '2026-12-15T00:01:20Z', optimizationId: before.id, proposalId: proposal.id, target: 'window', source: 'test', expiresAt });
    ledger.append({ kind: 'allocation', at: '2026-12-15T00:01:30Z', allocation: { ...a('r12', '2026-12-15T00:01:30Z'), form: 'now', visibility: 'surfaced', reason: 'learned window promotion', learningOptimizationId: before.id } });
    ledger.append({ kind: 'delivery', at: '2026-12-15T00:02:00Z', requestId: 'r12', form: 'now' });
    ledger.append({ kind: 'acted', at: '2026-12-15T00:02:30Z', requestId: 'r12', form: 'now' });
    const wrongProposal = ledger.all().map(e => e.kind === 'learning_applied' ? { ...e, proposalId: 'proposal:UNRELATED' } : e) as LedgerEvent[];
    assert.throws(() => verifyLearningOptimization(before.id, { events: wrongProposal, frame, now: new Date('2026-12-22T00:00:00Z') }), /proposalId/);
    const after = verifyLearningOptimization(before.id, { events: ledger.all(), frame, now: new Date('2026-12-22T00:00:00Z') });
    assert.equal(after.status, 'verified');
    assert.match(after.rule, /^learning:proposal:/);
  } finally { if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir; }
});

test('E3: an actual ignore action infers should_not_show/cutJ', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: at(1), allocation: a('r13', at(1)) },
    { kind: 'ignore', at: at(2), requestId: 'r13' },
  ];
  const r = inferActionRegrets(events);
  assert.equal(r.length, 1);
  assert.deepEqual([r[0].signal, r[0].type, r[0].cut], ['ignore', 'should_not_show', 'cutJ']);
});

test('E3: report.regret counts inferred regrets, not only retired manual enum records', () => {
  const events: LedgerEvent[] = [
    { kind: 'request_received', at: at(1), request: { id: 'r14', source: 'test', summary: 'x', class: 'signal', priority: 1 } },
    { kind: 'allocation', at: at(1), allocation: a('r14', at(1)) },
    { kind: 'ignore', at: at(2), requestId: 'r14' },
  ];
  const frame: any = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
  const rep = buildReport(events, frame, 7, new Date(at(3)));
  assert.equal(rep.regret.count, 1);
  assert.equal(rep.regret.byType.should_not_show, 1);
});

test('E3 E2E: pull-now action → confirmed window proposal → standard ingest promotion → delivery → verify', async () => {
  const prev = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-e3-e2e-'));
  try {
    const ledger = new Ledger(join(process.env.HOZO_ATTENTION_DIR!, 'l.jsonl'));
    const frame: any = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const t0 = Date.now(); const before = new Date(t0 - 5000).toISOString(); const t1 = new Date(t0 - 4000).toISOString();
    const oldReq: AttentionRequest = { id: 'e3-old', source: 'e2e-src', summary: 'old', class: 'decide', priority: 1, receivedAt: before };
    ledger.append({ kind: 'request_received', at: before, request: oldReq });
    ledger.append({ kind: 'allocation', at: before, allocation: a('e3-old', before, { disposition: 'accept', form: 'defer', visibility: 'listed' }) });
    ledger.append({ kind: 'allocation', at: t1, allocation: a('e3-old', t1, { disposition: 'accept', form: 'now', visibility: 'surfaced', pulledNow: true }) });
    const proposal = proposeLearningChanges(inferActionRegrets(ledger.all())).find(p => p.target === 'window');
    assert.ok(proposal); assert.deepEqual(proposal!.sources, ['e2e-src']);
    const rec = startLearningOptimization(proposal!, { events: ledger.all(), frame, now: new Date(t0) });
    const appliedEvent = learningAppliedEvent(rec, proposal!);
    assert.equal(appliedEvent.expiresAt, learningExpiresAt(rec));
    assert.ok(appliedEvent.expiresAt && Date.parse(appliedEvent.expiresAt) > t0);
    ledger.append(appliedEvent);
    await new Promise(r => setTimeout(r, 10));
    const next: AttentionRequest = { id: 'e3-new', source: 'e2e-src', summary: 'next', class: 'decide', priority: 1 };
    const ing = await ingestRequest(next, frame, ledger);
    assert.equal(ing.kind, 'ingested');
    if (ing.kind === 'ingested') {
      assert.equal(ing.allocation.form, 'now');
      assert.equal(ing.allocation.visibility, 'surfaced');
      assert.equal(ing.allocation.learningOptimizationId, rec.id);
    }
    ledger.append({ kind: 'delivery', at: new Date().toISOString(), requestId: 'e3-new', form: 'now' });
    ledger.append({ kind: 'acted', at: new Date().toISOString(), requestId: 'e3-new', form: 'now' });
    const again = await ingestRequest({ id: 'e3-new-2', source: 'e2e-src', summary: 'after first delivery', class: 'decide', priority: 1 }, frame, ledger);
    assert.equal(again.kind, 'ingested');
    if (again.kind === 'ingested') {
      assert.equal(again.allocation.form, 'now');
      assert.equal(again.allocation.visibility, 'surfaced');
      assert.equal(again.allocation.learningOptimizationId, rec.id);
    }
    const endAt = new Date(Date.parse(rec.createdAt) + rec.days * 86400000);
    assert.throws(() => verifyLearningOptimization(rec.id, { events: ledger.all(), frame, now: new Date(endAt.getTime() - 1) }), /fixed evaluation window not complete/);
    const verified = verifyLearningOptimization(rec.id, { events: ledger.all(), frame, now: endAt });
    assert.equal(verified.status, 'verified');
    assert.equal(verified.after, undefined);
  } finally { if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev; }
});

test('E3 fixed-window evaluation rejects a delivery-only result: a delivered request without a supporting attention outcome is not verified', async () => {
  const prev = process.env.HOZO_ATTENTION_DIR; process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-e3-fixed-eval-'));
  try {
    const ledger = new Ledger(join(process.env.HOZO_ATTENTION_DIR!, 'l.jsonl'));
    const frame: any = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const t0 = Date.now(); const beforeIso = new Date(t0 - 5000).toISOString();
    ledger.append({ kind: 'request_received', at: beforeIso, request: { id: 'old', source: 'fixed-src', summary: 'old', class: 'signal', priority: 1 } });
    ledger.append({ kind: 'allocation', at: beforeIso, allocation: a('old', beforeIso) });
    ledger.append({ kind: 'delivery', at: beforeIso, requestId: 'old', form: 'batch' });
    const proposal: any = { id: 'proposal:test-fixed', target: 'window', type: 'wrong_time', count: 1, regretIds: ['x'], sources: ['fixed-src'], signals: ['pull_now'], confidence: 'medium', suggestedChange: 'test', requiresHumanConfirm: true };
    const rec = startLearningOptimization(proposal, { events: ledger.all(), frame, now: new Date(t0), days: 1 });
    await new Promise(r => setTimeout(r, 5));
    const nowIso = new Date().toISOString();
    ledger.append({ kind: 'request_received', at: nowIso, request: { id: 'new', source: 'fixed-src', summary: 'new', class: 'signal', priority: 1 } });
    ledger.append({ kind: 'learning_applied', at: nowIso, optimizationId: rec.id, proposalId: 'proposal:test-fixed', target: 'window', source: 'fixed-src', expiresAt: learningExpiresAt(rec)! });
    ledger.append({ kind: 'allocation', at: nowIso, allocation: a('new', nowIso, { form: 'now', visibility: 'surfaced', learningOptimizationId: rec.id }) });
    ledger.append({ kind: 'delivery', at: nowIso, requestId: 'new', form: 'now' });
    assert.throws(() => verifyLearningOptimization(rec.id, { events: ledger.all(), frame, now: new Date(Date.parse(rec.createdAt) + rec.days * 86400000) }), /no supporting attention outcome \(acted\)/);
  } finally { if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev; }
});

test('verify rejects attention counter-evidence inside the fixed window: a promotion followed by ignore', () => {
  const prev = process.env.HOZO_ATTENTION_DIR; process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-e3-counter-evidence-'));
  try {
    const ledger = new Ledger(join(process.env.HOZO_ATTENTION_DIR!, 'l.jsonl'));
    const frame: any = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const proposal: any = { id: 'proposal:counter-evidence', target: 'window', type: 'wrong_time', count: 1, regretIds: ['x'], sources: ['counter-src'], signals: ['pull_now'], confidence: 'medium', suggestedChange: 'test', requiresHumanConfirm: true };
    const rec = startLearningOptimization(proposal, { events: [], frame, now: new Date('2026-12-15T00:00:00Z'), days: 1 });
    ledger.append(learningAppliedEvent(rec, proposal, new Date('2026-12-15T00:01:00Z')));
    ledger.append({ kind: 'request_received', at: '2026-12-15T00:01:30Z', request: { id: 'used-1', source: 'counter-src', summary: 'x', class: 'decide', priority: 1 } });
    ledger.append({ kind: 'allocation', at: '2026-12-15T00:01:40Z', allocation: a('used-1', '2026-12-15T00:01:40Z', { form: 'now', visibility: 'surfaced', learningOptimizationId: rec.id }) });
    ledger.append({ kind: 'delivery', at: '2026-12-15T00:02:00Z', requestId: 'used-1', form: 'now' });
    ledger.append({ kind: 'ignore', at: '2026-12-15T00:03:00Z', requestId: 'used-1' });
    assert.throws(
      () => verifyLearningOptimization(rec.id, { events: ledger.all(), frame, now: new Date('2026-12-16T00:00:00Z') }),
      /attention outcomes contradict this hypothesis: counterEvidence:window_promotion_followed_by_ignore/, 'a promoted request the human ignored is not evidence of success',
    );
  } finally { if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev; }
});

test('E3.e cutJ v2: ignore→confirmed demotion persists across later allocations after delivery until expiry, verified by fixed window', async () => {
  const prev = process.env.HOZO_ATTENTION_DIR; process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-e3-cutj-'));
  try {
    const ledger = new Ledger(join(process.env.HOZO_ATTENTION_DIR!, 'l.jsonl'));
    const frame: any = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], priorityRules: [], raw: {} };
    const t0 = Date.now(); const oldAt = new Date(t0 - 5000).toISOString();
    ledger.append({ kind: 'request_received', at: oldAt, request: { id: 'e3-cutj-old', source: 'e3-cutj-src', summary: 'old', class: 'signal', priority: 1 } });
    ledger.append({ kind: 'allocation', at: oldAt, allocation: a('e3-cutj-old', oldAt, { disposition: 'accept', form: 'now', visibility: 'surfaced' }) });
    ledger.append({ kind: 'ignore', at: new Date(t0 - 4000).toISOString(), requestId: 'e3-cutj-old' });
    const proposal = proposeLearningChanges(inferActionRegrets(ledger.all())).find(x => x.target === 'cutJ' && x.type === 'should_not_show');
    assert.ok(proposal); assert.deepEqual(proposal!.sources, ['e3-cutj-src']); assert.equal(learningApplyError(proposal!), undefined);
    const rec = startLearningOptimization(proposal!, { events: ledger.all(), frame, now: new Date(t0), days: 1 });
    ledger.append(learningAppliedEvent(rec, proposal!));
    await new Promise(r => setTimeout(r, 10));
    const ing = await ingestRequest({ id: 'e3-cutj-next', source: 'e3-cutj-src', summary: 'next', class: 'decide', priority: 2 }, frame, ledger);
    assert.equal(ing.kind, 'ingested'); if (ing.kind === 'ingested') { assert.equal(ing.allocation.form, 'batch'); assert.equal(ing.allocation.visibility, 'surfaced'); assert.equal(ing.allocation.learningOptimizationId, rec.id); }
    ledger.append({ kind: 'delivery', at: new Date().toISOString(), requestId: 'e3-cutj-next', form: 'batch' });
    ledger.append({ kind: 'ignore', at: new Date().toISOString(), requestId: 'e3-cutj-next' });
    const endAt = new Date(Date.parse(rec.createdAt) + rec.days * 86400000);
    const verified = verifyLearningOptimization(rec.id, { events: ledger.all(), frame, now: endAt }); assert.equal(verified.status, 'verified');
    const second = await ingestRequest({ id: 'e3-cutj-next2', source: 'e3-cutj-src', summary: 'next again', class: 'decide', priority: 2 }, frame, ledger);
    assert.equal(second.kind, 'ingested');
    if (second.kind === 'ingested') {
      assert.equal(second.allocation.learningOptimizationId, rec.id);
      assert.equal(second.allocation.form, 'batch');
      assert.ok(Date.parse(second.allocation.decidedAt) <= Date.parse(learningExpiresAt(rec)!));
    }
  } finally { if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev; }
});

test('E3.e cutJ: should_show promotes an absorbed allocation next round; wrong_form stays advisory', () => {
  const at = '2026-12-15T01:00:00.000Z';
  const ev = { kind: 'learning_applied' as const, at, optimizationId: 'opt-cutj', proposalId: 'proposal:cutJ', target: 'cutJ' as const, cutType: 'should_show' as const, source: 's1', expiresAt: '2026-12-16T00:00:00.000Z' };
  const alloc = a('r-cutj', at, { disposition: 'absorb', form: 'defer', visibility: 'absorbed', release: 'n/a', execution: 'n/a' });
  applyCutJLearning(alloc, [ev], 's1');
  assert.equal(alloc.disposition, 'accept'); assert.equal(alloc.form, 'now'); assert.equal(alloc.visibility, 'surfaced'); assert.equal(alloc.learningOptimizationId, 'opt-cutj');
  const wrong = { ...ev, optimizationId: 'opt-wrong', cutType: 'wrong_form' as const };
  const untouched = a('r-wrong', at, { disposition: 'accept', form: 'now', visibility: 'surfaced' });
  applyCutJLearning(untouched, [wrong], 's1');
  assert.equal(untouched.form, 'now'); assert.equal(untouched.learningOptimizationId, undefined);
  assert.match(learningApplyError({ id: 'p', target: 'cutJ', type: 'wrong_form', count: 1, regretIds: [], sources: ['s1'], signals: ['edited'], confidence: 'high', suggestedChange: 'x', requiresHumanConfirm: true }) ?? '', /advisory/);
});

test('E3.e cutJ: ignores from two sources split into per-source proposals and both are applicable', () => {
  const events: LedgerEvent[] = [
    { kind: 'request_received', at: at(1), request: { id: 'm-alpha', source: 'alpha', summary: 'a', class: 'signal', priority: 1 } },
    { kind: 'allocation', at: at(1), allocation: a('m-alpha', at(1)) },
    { kind: 'ignore', at: at(2), requestId: 'm-alpha' },
    { kind: 'request_received', at: at(1), request: { id: 'm-beta', source: 'beta', summary: 'b', class: 'signal', priority: 1 } },
    { kind: 'allocation', at: at(1), allocation: a('m-beta', at(1)) },
    { kind: 'ignore', at: at(2), requestId: 'm-beta' },
  ];
  const ps = proposeLearningChanges(inferActionRegrets(events)).filter(p => p.target === 'cutJ' && p.type === 'should_not_show');
  assert.equal(ps.length, 2); assert.deepEqual(ps.map(p => p.sources).sort(), [['alpha'], ['beta']]);
  for (const p of ps) assert.equal(learningApplyError(p), undefined);
});

test('E3 v2: learning_applied needs a valid expiresAt, applies through expiry, and stops after expiry or revocation', () => {
  const learning: LedgerEvent = { kind: 'learning_applied', at: at(1), optimizationId: 'opt-ttl', proposalId: 'proposal:ttl', target: 'window', source: 's-ttl', expiresAt: at(30) };
  const deferred = (id: string, time: string) => a(id, time, { disposition: 'accept', release: 'wait', form: 'defer', visibility: 'listed' });
  const atEdge = deferred('r-ttl-edge', at(30));
  applyWindowLearning(atEdge, [learning], 's-ttl');
  assert.equal(atEdge.form, 'now');
  assert.equal(atEdge.learningOptimizationId, 'opt-ttl');
  const after = deferred('r-ttl-after', at(31));
  applyWindowLearning(after, [learning], 's-ttl');
  assert.equal(after.form, 'defer');
  assert.equal(after.learningOptimizationId, undefined);
  const legacy: LedgerEvent = { kind: 'learning_applied', at: at(1), optimizationId: 'opt-legacy', proposalId: 'proposal:legacy', target: 'window', source: 's-ttl' };
  const legacyAlloc = deferred('r-ttl-legacy', at(2));
  applyWindowLearning(legacyAlloc, [legacy], 's-ttl');
  assert.equal(legacyAlloc.form, 'defer');
  assert.equal(legacyAlloc.learningOptimizationId, undefined);
  const invalid: LedgerEvent = { kind: 'learning_applied', at: at(1), optimizationId: 'opt-invalid', target: 'window', source: 's-ttl', expiresAt: 'not-a-date' };
  const invalidAlloc = deferred('r-ttl-invalid', at(2));
  applyWindowLearning(invalidAlloc, [invalid], 's-ttl');
  assert.equal(invalidAlloc.form, 'defer');
  const revoked: LedgerEvent = { kind: 'learning_revoked', at: at(2), optimizationId: 'opt-ttl' };
  const revokedAlloc = deferred('r-ttl-revoked', at(3));
  applyWindowLearning(revokedAlloc, [learning, revoked], 's-ttl');
  assert.equal(revokedAlloc.form, 'defer');
  assert.equal(revokedAlloc.learningOptimizationId, undefined);
  const reapplied = deferred('r-ttl-reapplied', at(3));
  applyWindowLearning(reapplied, [learning, revoked, learning], 's-ttl');
  assert.equal(reapplied.form, 'now');
  assert.equal(reapplied.learningOptimizationId, 'opt-ttl');
  const cutJ: LedgerEvent = { kind: 'learning_applied', at: at(1), optimizationId: 'opt-ttl-cutj', target: 'cutJ', cutType: 'should_not_show', source: 's-ttl', expiresAt: at(30) };
  const cutBefore = a('r-ttl-cutj-1', at(30), { disposition: 'accept', form: 'now', visibility: 'surfaced' });
  applyCutJLearning(cutBefore, [cutJ], 's-ttl');
  assert.equal(cutBefore.form, 'batch');
  assert.equal(cutBefore.learningOptimizationId, 'opt-ttl-cutj');
  const cutAfter = a('r-ttl-cutj-2', at(31), { disposition: 'accept', form: 'now', visibility: 'surfaced' });
  applyCutJLearning(cutAfter, [cutJ], 's-ttl');
  assert.equal(cutAfter.form, 'now');
  assert.equal(cutAfter.learningOptimizationId, undefined);
});

test('E3 v2: learningUseSummary derives uses, later outcomes, and observational counterEvidence per optimization id', () => {
  const learning = (id: string, target: 'window' | 'cutJ', source: string, cutType?: RegretKind): Extract<LedgerEvent, { kind: 'learning_applied' }> => ({
    kind: 'learning_applied', at: at(1), optimizationId: id, proposalId: 'proposal:' + id, target, ...(cutType ? { cutType } : {}), source, expiresAt: at(60),
  });
  const use = (id: string, requestId: string, extra: Partial<Allocation> = {}): LedgerEvent => ({ kind: 'allocation', at: at(2), allocation: a(requestId, at(2), { learningOptimizationId: id, ...extra }) });
  const events: LedgerEvent[] = [
    learning('opt-ns', 'cutJ', 's-ns', 'should_not_show'),
    learning('opt-ss', 'cutJ', 's-ss', 'should_show'),
    learning('opt-win', 'window', 's-win'),
    learning('opt-unused', 'window', 's-unused'),
    use('opt-ns', 'r-ns-1', { form: 'batch', visibility: 'surfaced' }),
    use('opt-ns', 'r-ns-2', { form: 'batch', visibility: 'surfaced' }),
    { kind: 'delivery', at: at(3), requestId: 'r-ns-1', form: 'batch' },
    { kind: 'allocation', at: at(4), allocation: a('r-ns-1', at(4), { form: 'now', visibility: 'surfaced', pulledNow: true }) },
    { kind: 'acted', at: at(5), requestId: 'r-ns-2', form: 'batch' },
    use('opt-ss', 'r-ss-1', { form: 'now', visibility: 'surfaced' }),
    { kind: 'delivery', at: at(3), requestId: 'r-ss-1', form: 'now' },
    { kind: 'ignore', at: at(4), requestId: 'r-ss-1' },
    { kind: 'delivery', at: at(1), requestId: 'r-win-ignore', form: 'now' },
    use('opt-win', 'r-win-ignore', { form: 'now', visibility: 'surfaced' }),
    use('opt-win', 'r-win-defer', { form: 'now', visibility: 'surfaced' }),
    use('opt-win', 'r-win-defer', { form: 'now', visibility: 'surfaced', revision: 2 }),
    use('opt-win', 'r-win-unpull', { form: 'now', visibility: 'surfaced' }),
    use('opt-win', 'r-win-acted', { form: 'now', visibility: 'surfaced' }),
    { kind: 'delivery', at: at(3), requestId: 'r-win-acted', form: 'now' },
    { kind: 'acted', at: at(4), requestId: 'r-win-acted', form: 'now' },
    { kind: 'ignore', at: at(3), requestId: 'r-win-ignore' },
    { kind: 'defer', at: at(3), requestId: 'r-win-defer' },
    { kind: 'unpull', at: at(3), requestId: 'r-win-unpull' },
  ];
  const byId = new Map(learningUseSummary(events).map(x => [x.optimizationId, x]));
  const ns = byId.get('opt-ns')!;
  assert.equal(ns.uses, 2);
  assert.deepEqual(ns.requestIds, ['r-ns-1', 'r-ns-2']);
  assert.deepEqual(ns.outcomes.map(o => o.requestId + ':' + o.kind), ['r-ns-1:delivered', 'r-ns-1:pull_now', 'r-ns-2:acted']);
  assert.deepEqual(ns.counterEvidence.map(c => c.classification), ['counterEvidence:should_not_show_demotion_followed_by_pull_now']);
  assert.equal(ns.counterEvidence[0].requestId, 'r-ns-1');
  assert.equal(ns.counterEvidence[0].outcome, 'pull_now');
  assert.match(ns.counterEvidence[0].note, /observational/);
  assert.equal(ns.target, 'cutJ'); assert.equal(ns.cutType, 'should_not_show'); assert.equal(ns.source, 's-ns'); assert.equal(ns.expiresAt, at(60));
  const ss = byId.get('opt-ss')!;
  assert.equal(ss.uses, 1);
  assert.deepEqual(ss.outcomes.map(o => o.kind), ['delivered', 'ignore']);
  assert.deepEqual(ss.counterEvidence.map(c => c.classification), ['counterEvidence:should_show_promotion_followed_by_ignore']);
  const win = byId.get('opt-win')!;
  assert.equal(win.uses, 4, 'uses counts distinct requests, not repeated allocations of the same request');
  assert.deepEqual(win.outcomes.map(o => o.requestId + ':' + o.kind), ['r-win-acted:delivered', 'r-win-acted:acted', 'r-win-ignore:ignore', 'r-win-defer:defer', 'r-win-unpull:unpull']);
  assert.deepEqual(win.counterEvidence.map(c => c.classification), [
    'counterEvidence:window_promotion_followed_by_ignore',
    'counterEvidence:window_promotion_followed_by_defer',
    'counterEvidence:window_promotion_followed_by_unpull',
  ]);
  assert.equal(byId.get('opt-unused')!.uses, 0);
  assert.deepEqual(byId.get('opt-unused')!.outcomes, []);
});

test('E3 v2: learningRevocationEvent requires an applied learning optimization', () => {
  const prev = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-learn-revoke-'));
  try {
    const frame: any = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const proposal = { id: 'proposal:revoke', target: 'window' as const, type: 'wrong_time' as const, count: 1, regretIds: [], sources: ['s'], signals: ['pull_now' as const], confidence: 'medium' as const, suggestedChange: 'x', requiresHumanConfirm: true as const };
    const rec = startLearningOptimization(proposal, { events: [], frame, now: new Date('2026-12-15T00:00:00Z') });
    assert.throws(() => learningRevocationEvent(rec.id, { events: [] }), /has not been applied/);
    const applied = learningAppliedEvent(rec, proposal, new Date('2026-12-15T00:01:00Z'));
    const revocation = learningRevocationEvent(rec.id, { events: [applied], now: new Date('2026-12-15T00:02:00Z') });
    assert.equal(revocation.kind, 'learning_revoked');
    assert.equal(revocation.optimizationId, rec.id);
    assert.equal(revocation.at, '2026-12-15T00:02:00.000Z');
  } finally { if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev; }
});

test('E3 v2: N:1 merge carries learned effect/marker for verify but does not count as another use', async () => {
  const prev = process.env.HOZO_ATTENTION_DIR; process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-e3-merge-verify-'));
  try {
    const ledger = new Ledger(join(process.env.HOZO_ATTENTION_DIR!, 'l.jsonl'));
    const frame: any = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: { policies: ['P-ATTN-04'] } };
    const t0 = Date.now(); const oldAt = new Date(t0 - 5000).toISOString();
    ledger.append({ kind: 'request_received', at: oldAt, request: { id: 'merge-old', source: 'merge-src', summary: 'old', class: 'signal', priority: 1 } });
    ledger.append({ kind: 'allocation', at: oldAt, allocation: a('merge-old', oldAt, { disposition: 'accept', form: 'now', visibility: 'surfaced' }) });
    ledger.append({ kind: 'ignore', at: new Date(t0 - 4000).toISOString(), requestId: 'merge-old' });
    const proposal = proposeLearningChanges(inferActionRegrets(ledger.all())).find(x => x.target === 'cutJ' && x.type === 'should_not_show')!;
    const rec = startLearningOptimization(proposal, { events: ledger.all(), frame, now: new Date(t0), days: 1 });
    ledger.append({ kind: 'learning_applied', at: new Date(t0 + 1).toISOString(), optimizationId: rec.id, proposalId: proposal.id, target: 'cutJ', cutType: 'should_not_show', source: 'merge-src', expiresAt: JSON.parse(rec.note!).evaluation.endAt });
    await new Promise(r => setTimeout(r, 10));
    const first = await ingestRequest({ id: 'merge-use', source: 'merge-src', summary: 'same item', class: 'decide', priority: 2 }, frame, ledger);
    assert.equal(first.kind, 'ingested'); if (first.kind === 'ingested') { assert.equal(first.allocation.form, 'batch'); assert.equal(first.allocation.learningOptimizationId, rec.id); }
    const second = await ingestRequest({ id: 'merge-use2', source: 'merge-src', summary: 'same item', class: 'decide', priority: 2 }, frame, ledger);
    assert.equal(second.kind, 'merged');
    // A legacy-delivered anchor is terminal/closed for dedupe now, so deliver only after the merge.
    ledger.append({ kind: 'delivery', at: new Date().toISOString(), requestId: 'merge-use', form: 'batch' });
    ledger.append({ kind: 'ignore', at: new Date().toISOString(), requestId: 'merge-use' });
    const allocations = ledger.all().filter((e): e is Extract<LedgerEvent,{kind:'allocation'}> => e.kind === 'allocation');
    const latest = allocations[allocations.length - 1].allocation;
    assert.ok(latest.requestIds.includes('merge-use2')); assert.deepEqual(latest.mergedFrom, ['merge-use2']); assert.equal(latest.form, 'batch');
    assert.equal(latest.learningOptimizationId, rec.id, 'merge carries the learned effect attribution for verify');
    const view = learningUseSummary(ledger.all()).find(x => x.optimizationId === rec.id)!;
    assert.equal(view.uses, 1, 'mechanical N:1 merge does not inflate use count');
    const endAt = new Date(Date.parse(rec.createdAt) + rec.days * 86400000);
    const verified = verifyLearningOptimization(rec.id, { events: ledger.all(), frame, now: endAt });
    assert.equal(verified.status, 'verified');
  } finally { if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev; }
});

test('N4 P1-2: newer inapplicable scoped hypothesis does not shadow an older applicable wildcard hypothesis', () => {
  const expiry = at(60);
  const wildcardNS: LedgerEvent = { kind: 'learning_applied', at: at(1), optimizationId: 'opt-ns', proposalId: 'p-ns', target: 'cutJ', cutType: 'should_not_show', source: 's1', expiresAt: expiry };
  const scopedSS: LedgerEvent = { kind: 'learning_applied', at: at(2), optimizationId: 'opt-ss', proposalId: 'p-ss', target: 'cutJ', cutType: 'should_show', source: 's1', expiresAt: expiry, scope: { class: 'signal', kind: 'task' } };
  const events = [wildcardNS, scopedSS];
  const acceptNow = a('rns', at(3), { disposition: 'accept', form: 'now', visibility: 'surfaced' });
  applyCutJLearning(acceptNow, events, 's1', { class: 'signal', kind: 'task' });
  assert.equal(acceptNow.form, 'batch', 'older wildcard should_not_show still applies');
  assert.equal(acceptNow.learningOptimizationId, 'opt-ns');
  const absorb = a('rss', at(3), { disposition: 'absorb', form: 'defer', visibility: 'absorbed', release: 'n/a', execution: 'n/a' });
  applyCutJLearning(absorb, events, 's1', { class: 'signal', kind: 'task' });
  assert.equal(absorb.disposition, 'accept'); assert.equal(absorb.form, 'now'); assert.equal(absorb.visibility, 'surfaced');
  assert.equal(absorb.learningOptimizationId, 'opt-ss', 'newer scoped should_show applies to absorb');
  // reverse direction: older wildcard should_show + newer scoped should_not_show
  const wildcardSS: LedgerEvent = { ...wildcardNS, optimizationId: 'opt-ss-old', cutType: 'should_show' };
  const scopedNS: LedgerEvent = { ...scopedSS, optimizationId: 'opt-ns-new', cutType: 'should_not_show' };
  const reverse = [wildcardSS, scopedNS];
  const acceptNow2 = a('rns2', at(3), { disposition: 'accept', form: 'now', visibility: 'surfaced' });
  applyCutJLearning(acceptNow2, reverse, 's1', { class: 'signal', kind: 'task' });
  assert.equal(acceptNow2.form, 'batch'); assert.equal(acceptNow2.learningOptimizationId, 'opt-ns-new');
  const absorb2 = a('rss2', at(3), { disposition: 'absorb', form: 'defer', visibility: 'absorbed', release: 'n/a', execution: 'n/a' });
  applyCutJLearning(absorb2, reverse, 's1', { class: 'signal', kind: 'task' });
  assert.equal(absorb2.disposition, 'accept'); assert.equal(absorb2.form, 'now');
  assert.equal(absorb2.learningOptimizationId, 'opt-ss-old');
});

test('N4 P1-3: cutJ should_not_show never lowers urgent/deadline/irreversible allocations', () => {
  const ev: LedgerEvent = { kind: 'learning_applied', at: at(1), optimizationId: 'opt-ns-u', proposalId: 'p-u', target: 'cutJ', cutType: 'should_not_show', source: 's1', expiresAt: at(60) };
  const urgent = a('u-urgent', at(2), { form: 'now', visibility: 'surfaced', urgent: true });
  applyCutJLearning(urgent, [ev], 's1', { class: 'deadline' });
  assert.equal(urgent.form, 'now'); assert.equal(urgent.learningOptimizationId, undefined);
  const deadline = a('u-deadline', at(2), { form: 'now', visibility: 'surfaced' });
  applyCutJLearning(deadline, [ev], 's1', { class: 'deadline' });
  assert.equal(deadline.form, 'now'); assert.equal(deadline.learningOptimizationId, undefined);
  const irrev = a('u-irrev', at(2), { form: 'now', visibility: 'surfaced' });
  applyCutJLearning(irrev, [ev], 's1', { class: 'signal', irreversible: true });
  assert.equal(irrev.form, 'now'); assert.equal(irrev.learningOptimizationId, undefined);
  const normal = a('u-normal', at(2), { form: 'now', visibility: 'surfaced' });
  applyCutJLearning(normal, [ev], 's1', { class: 'signal' });
  assert.equal(normal.form, 'batch'); assert.equal(normal.learningOptimizationId, 'opt-ns-u');
});

test('N4 P1-3: verify rejects an urgent demotion record that had no surface effect', () => {
  const prev = process.env.HOZO_ATTENTION_DIR; process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-n4-urgent-verify-'));
  try {
    const ledger = new Ledger(join(process.env.HOZO_ATTENTION_DIR!, 'l.jsonl'));
    const frame: any = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const t0 = Date.now();
    const proposal = { id: 'proposal:n4-urgent', target: 'cutJ' as const, type: 'should_not_show' as const, count: 1, regretIds: [], sources: ['s1'], signals: ['ignore' as const], confidence: 'medium' as const, suggestedChange: 'x', requiresHumanConfirm: true as const };
    const rec = startLearningOptimization(proposal, { events: [], frame, now: new Date(t0), days: 1 });
    ledger.append(learningAppliedEvent(rec, proposal, new Date(t0 + 1)));
    const at1 = new Date(t0 + 1000).toISOString();
    ledger.append({ kind: 'request_received', at: at1, request: { id: 'u-old', source: 's1', summary: '截止事情', class: 'deadline', priority: 3 } });
    ledger.append({ kind: 'allocation', at: at1, allocation: a('u-old', at1, { form: 'batch', disposition: 'accept', visibility: 'surfaced', urgent: true, learningOptimizationId: rec.id }) });
    ledger.append({ kind: 'delivery', at: new Date(t0 + 1100).toISOString(), requestId: 'u-old', form: 'batch' });
    const endAt = new Date(Date.parse(rec.createdAt) + rec.days * 86400000);
    assert.throws(() => verifyLearningOptimization(rec.id, { events: ledger.all(), frame, now: endAt }), /urgent allocation/);
  } finally { if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev; }
});

test('N4 P2-4: fixed-window evaluation counts only source+scope traffic and requires a supporting attention outcome', async () => {
  const prev = process.env.HOZO_ATTENTION_DIR; process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-n4-scoped-eval-'));
  try {
    const ledger = new Ledger(join(process.env.HOZO_ATTENTION_DIR!, 'l.jsonl'));
    const frame: any = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep' }], priorityRules: [], raw: {} };
    const t0 = Date.now();
    const oldAt = new Date(t0 - 5000).toISOString();
    ledger.append({ kind: 'request_received', at: oldAt, request: { id: 'tgt-old', source: 'tgt-src', summary: '旧', class: 'decide', priority: 2 } });
    ledger.append({ kind: 'allocation', at: oldAt, allocation: a('tgt-old', oldAt) });
    ledger.append({ kind: 'request_received', at: oldAt, request: { id: 'same-src-other-scope', source: 'tgt-src', summary: 'scope 外', class: 'signal', priority: 1 } });
    ledger.append({ kind: 'delivery', at: new Date(t0 - 4000).toISOString(), requestId: 'same-src-other-scope', form: 'batch' });
    ledger.append({ kind: 'request_received', at: oldAt, request: { id: 'other-src', source: 'other-src', summary: '别的来源', class: 'decide', priority: 2 } });
    ledger.append({ kind: 'delivery', at: new Date(t0 - 3000).toISOString(), requestId: 'other-src', form: 'now' });
    const proposal = { id: 'proposal:n4-scoped-eval', target: 'cutJ' as const, type: 'should_not_show' as const, count: 2, regretIds: ['x'], sources: ['tgt-src'], signals: ['ignore' as const], confidence: 'medium' as const, suggestedChange: 'x', requiresHumanConfirm: true as const, scope: { class: 'decide' as const } };
    const rec = startLearningOptimization(proposal, { events: ledger.all(), frame, now: new Date(t0), days: 1 });
    const evaluation = JSON.parse(rec.note!).evaluation;
    assert.equal(evaluation.baselineReceived, 1, 'only the target-scope request is in the baseline');
    assert.equal(evaluation.metric, 'attention_outcome');
    assert.equal(evaluation.minimumSupport, 1);
    ledger.append(learningAppliedEvent(rec, proposal, new Date(t0 + 1)));
    await new Promise(r => setTimeout(r, 10));
    const ing = await ingestRequest({ id: 'tgt-new', source: 'tgt-src', summary: 'new', class: 'decide', priority: 2 }, frame, ledger);
    assert.equal(ing.kind, 'ingested');
    if (ing.kind === 'ingested') { assert.equal(ing.allocation.form, 'batch'); assert.equal(ing.allocation.learningOptimizationId, rec.id); }
    ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: { id: 'after-other-scope', source: 'tgt-src', summary: 'scope 外 after', class: 'signal', priority: 1 } });
    ledger.append({ kind: 'delivery', at: new Date().toISOString(), requestId: 'after-other-scope', form: 'batch' });
    ledger.append({ kind: 'ignore', at: new Date().toISOString(), requestId: 'after-other-scope' });
    ledger.append({ kind: 'delivery', at: new Date().toISOString(), requestId: 'other-src', form: 'now' });
    ledger.append({ kind: 'ignore', at: new Date().toISOString(), requestId: 'other-src' });
    ledger.append({ kind: 'acted', at: new Date().toISOString(), requestId: 'tgt-new', form: 'batch' });
    const endAt = new Date(Date.parse(rec.createdAt) + rec.days * 86400000);
    assert.throws(() => verifyLearningOptimization(rec.id, { events: ledger.all(), frame, now: endAt }), /no supporting attention outcome \(ignore\)/, 'out-of-scope attention outcomes do not satisfy the metric');
    ledger.append({ kind: 'ignore', at: new Date().toISOString(), requestId: 'tgt-new' });
    const verified = verifyLearningOptimization(rec.id, { events: ledger.all(), frame, now: endAt });
    assert.equal(verified.status, 'verified');
  } finally { if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev; }
});
