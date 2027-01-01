import test from 'node:test';
import assert from 'node:assert/strict';
import { replayAllocations, renderReplayReport } from './replay.js';
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot, LedgerEvent, VFactors } from '../core/types.js';

const frame: Frame = {
  domain: 'work', version: 15, status: 'active', todo: [], goal: [{ id: 'g1', text: 'g', doneWhen: 'd' }],
  inScope: [], outOfScope: [], never: ['never-match'], notManaged: [],
  windows: [{ id: 'w', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], priorityRules: [],
  raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-06'] }, autonomy: { level: 2 },
  budget: { deepPerDay: 6, glancePerDay: 20, interruptionsPerHour: 3 },
};
const high: VFactors = { disagreement: 1, monitor: 1, option: 1, risk: 1 };
const low: VFactors = { disagreement: 0.05, monitor: 0.05, option: 0.05, risk: 0.05 };

function req(id: string, summary: string): AttentionRequest {
  return { id, source: 'test', summary, class: 'decide', priority: 2, kind: 'decision' };
}
function alloc(id: string, form: 'now' | 'batch' | 'defer', at: string, extra: Partial<Allocation> = {}): Allocation {
  return {
    requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form, priority: 2,
    visibility: form === 'now' ? 'surfaced' : 'listed', mergedFrom: [], priorRefs: [], reason: 'actual', decidedAt: at, ...extra,
  };
}
function judge(id: string, at: string, form: 'now' | 'batch' | 'defer', v: VFactors): LedgerEvent {
  const judged: JudgeSnapshot = { class: 'decide', priority: 2, kind: 'decision', v, form, rationale: 'test judge' };
  return { kind: 'judge', at, requestId: id, judged };
}

test('replay compares current allocation (v/c included) with historical decisions and user outcomes without writing', () => {
  const events: LedgerEvent[] = [
    { kind: 'request_received', at: '2026-12-29T01:00:00.000Z', request: req('a', '选择部署窗口') },
    judge('a', '2026-12-29T01:00:01.000Z', 'defer', high),
    { kind: 'allocation', at: '2026-12-29T01:00:01.000Z', allocation: alloc('a', 'defer', '2026-12-29T01:00:01.000Z', { reason: 'old defer' }) },
    { kind: 'ignore', at: '2026-12-29T01:01:00.000Z', requestId: 'a' },
    { kind: 'request_received', at: '2026-12-29T01:02:00.000Z', request: req('b', '回滚方案确认') },
    judge('b', '2026-12-29T01:02:01.000Z', 'batch', low),
    { kind: 'allocation', at: '2026-12-29T01:02:01.000Z', allocation: alloc('b', 'batch', '2026-12-29T01:02:01.000Z', { reason: 'old batch' }) },
    { kind: 'allocation', at: '2026-12-29T01:03:00.000Z', allocation: alloc('b', 'now', '2026-12-29T01:03:00.000Z', { reason: 'user pull now', pulledNow: true, revision: 2 }) },
    { kind: 'request_received', at: '2026-12-29T01:04:00.000Z', request: req('c', '紧急确认') },
    judge('c', '2026-12-29T01:04:01.000Z', 'now', low),
    { kind: 'allocation', at: '2026-12-29T01:04:01.000Z', allocation: alloc('c', 'now', '2026-12-29T01:04:01.000Z', { reason: 'old now' }) },
    { kind: 'ignore', at: '2026-12-29T01:05:00.000Z', requestId: 'c' },
  ];
  const before = JSON.stringify(events);
  const report = replayAllocations({ events, frame, now: new Date('2026-12-29T02:00:00.000Z') });
  const byId = new Map(report.rows.map(row => [row.requestId, row]));
  const a = byId.get('a')!;
  assert.equal(a.actual.form, 'defer');
  assert.equal(a.replayed.form, 'batch', 'high v/c promotes the judge defer to batch');
  assert.equal(a.replayed.reason, 'judge defer promoted: high value/cost');
  assert.equal(a.replayed.cost, 2.25);
  assert.equal(a.outcome, 'ignored');
  assert.deepEqual(a.agreement, { disposition: true, form: false });
  const b = byId.get('b')!;
  assert.equal(b.actual.form, 'batch');
  assert.equal(b.replayed.form, 'defer', 'low v/c demotes the judge batch to defer');
  assert.equal(b.replayed.reason, 'judge batch demoted: low value/cost');
  assert.equal(b.outcome, 'pulled_now', 'the later user pull-now is the outcome evidence');
  const c = byId.get('c')!;
  assert.equal(c.replayed.form, 'now', 'an explicit judge now is not removed by low v/c');
  assert.deepEqual(c.agreement, { disposition: true, form: true });
  assert.equal(c.outcome, 'ignored');
  assert.equal(report.summary.requestsWithAllocation, 3);
  assert.equal(report.summary.replayedWithJudge, 3);
  assert.equal(report.summary.formAgreement, 1);
  assert.equal(report.summary.dispositionAgreement, 3);
  assert.equal(report.summary.formChanged, 2);
  assert.equal(report.summary.valueCostAdjusted, 2);
  assert.equal(report.summary.judgeFormChanged, 2);
  assert.equal(report.summary.lowValueNow, 1);
  assert.equal(report.summary.pulledFromDefer, 1);
  assert.equal(report.summary.outcomes.ignored, 2);
  assert.equal(report.summary.outcomes.pulled_now, 1);
  assert.equal(report.summary.replayedFormOutcomes.defer.pulled_now, 1);
  assert.equal(JSON.stringify(events), before, 'replay never mutates or writes the ledger');
  const text = renderReplayReport(report);
  assert.match(text, /value\/cost adjusted: 2/);
  assert.match(text, /replayed defer then pulled now: 1/);
});

test('replay uses the first judge-informed allocation (daemon upgrade) and counts no-judge requests as skipped', () => {
  const events: LedgerEvent[] = [
    { kind: 'request_received', at: '2026-12-29T01:00:00.000Z', request: req('e', '部署确认') },
    { kind: 'allocation', at: '2026-12-29T01:00:01.000Z', allocation: alloc('e', 'defer', '2026-12-29T01:00:01.000Z', { reason: 'unjudged initial' }) },
    judge('e', '2026-12-29T01:00:02.000Z', 'defer', high),
    { kind: 'allocation', at: '2026-12-29T01:00:03.000Z', allocation: alloc('e', 'defer', '2026-12-29T01:00:03.000Z', { reason: 'judge defer', revision: 2 }) },
    { kind: 'request_received', at: '2026-12-29T01:01:00.000Z', request: req('n', '没有 judge 的请求') },
    { kind: 'allocation', at: '2026-12-29T01:01:01.000Z', allocation: alloc('n', 'now', '2026-12-29T01:01:01.000Z') },
  ];
  const report = replayAllocations({ events, frame });
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].requestId, 'e');
  assert.equal(report.rows[0].actual.reason, 'judge defer', 'the judged upgrade allocation is the historical comparator');
  assert.equal(report.rows[0].replayed.form, 'batch');
  assert.equal(report.summary.requestsWithAllocation, 2);
  assert.equal(report.summary.replayedWithJudge, 1);
  assert.equal(report.summary.skippedNoJudge, 1);
});
