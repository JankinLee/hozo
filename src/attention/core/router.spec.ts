import { test } from 'node:test';
import assert from 'node:assert/strict';
import { route as routeImpl } from './router.js';
import { allocationDeliveryState } from './delivery-window.js';
import { localYmd } from './surface-state.js';
import { EMPTY_AUTONOMY_CALIBRATION } from './types.js';
const route = (request: any, frame: any, now?: any, spend?: any, judged?: any) => routeImpl(request, frame, now, spend, judged, EMPTY_AUTONOMY_CALIBRATION);
import type { AttentionRequest, Frame, JudgeSnapshot } from './types.js';

const frame: Frame = {
  domain: 'work',
  version: 1,
  status: 'active',
  todo: [],
  goal: [],
  inScope: [],
  outOfScope: ['纯通知'],
  never: ['未 @ 我 的群消息'],
  notManaged: [],
  windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep' }],
  priorityRules: [],
  raw: { policies: ['P-ATTN-02'] },
  autonomy: { level: 2 },
};

function req(partial: Partial<AttentionRequest>): AttentionRequest {
  return { id: 'r1', source: 'test', summary: 'x', class: 'decide', priority: 2, ...partial };
}

const now = new Date('2026-12-11T10:00:00+08:00');

function judged(form: 'now' | 'batch' | 'defer', cls: 'decide' | 'signal' = 'decide'): JudgeSnapshot {
  return {
    class: cls,
    priority: cls === 'decide' ? 2 : 1,
    kind: 'decision',
    v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 },
    form,
    rationale: 'test',
  };
}



test('never -> reject + self_heal', () => {
  const a = route(req({ summary: '未 @ 我 的群消息' }), frame, now);
  assert.equal(a.disposition, 'reject');
  assert.equal(a.release, 'self_heal');
});

test('unjudged outcome -> accept for human, not auto-absorb', () => {
  const a = route(req({ class: 'outcome' }), frame, now);
  assert.equal(a.disposition, 'accept');
  assert.equal(a.visibility, 'surfaced');
  assert.equal(a.reason, 'outcome unjudged: present for human');
  const ruled = route(req({ class: 'outcome' }), frame, now, undefined, { ...judged('defer'), class: 'outcome', origin: 'rule' });
  assert.equal(ruled.disposition, 'accept');
  assert.equal(ruled.reason, 'outcome unjudged: present for human');
});

test('trusted LLM-judged outcome -> accept but no attention needed', () => {
  const a = route(req({ class: 'outcome' }), frame, now, undefined, { ...judged('defer'), class: 'outcome', kind: 'status' });
  assert.equal(a.disposition, 'accept');
  assert.equal(a.release, 'n/a', 'low-risk no-attention outcome is low_risk_decide, not a self_heal release signal');
  assert.equal(a.visibility, 'absorbed');
  assert.equal(a.form, 'defer');
  assert.equal(a.autonomy?.capability, 'low_risk_decide');
  assert.equal(a.autonomy?.allowed, true);
  assert.equal(a.reason, 'low-risk outcome: local record');
});

test('decide priority 2 -> now', () => {
  const a = route(req({ priority: 2 }), frame, now);
  assert.equal(a.form, 'now');
  assert.equal(a.disposition, 'accept');
});

test('M10 source return is gated by Frame capability grant and channel, not Frame preset', () => {
  const sourceJudge: JudgeSnapshot = {
    class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now',
    rationale: 'needs source analysis', origin: 'llm', intent: 'decision',
    m10: { sufficiency: 'source_analysis_required', grounds: { analyzed: ['known path'], impacts: ['known impact'], missing: ['source-only analysis'] }, rationale: 'missing source grounds' },
    urgency: { immediate: false, evidence: [] },
  };
  const capable = req({ id: 'grant-1', source: 'claude', sourceRef: { hookEventName: 'PermissionRequest', sessionId: 's1', toolName: 'Bash' } });
  const grantedFrame: Frame = { ...frame, capabilityGrants: [{ id: 'm10.source_return', grantedBy: 'owner' }] };
  assert.equal(route(capable, frame, now, undefined, sourceJudge).disposition, 'accept', 'work Frame without a grant does not auto-return');
  const returned = route(capable, grantedFrame, now, undefined, sourceJudge);
  assert.equal(returned.disposition, 'return');
  assert.equal(returned.reason, 'm10: source analysis required');
  assert.equal(returned.visibility, 'absorbed');
  const general: Frame = { ...frame, raw: { ...frame.raw, preset: 'general' } };
  assert.equal(route(capable, general, now, undefined, sourceJudge).disposition, 'return', 'legacy general Frame without a field keeps its default grant');
  const turn = req({ id: 'turn-1', source: 'dsh', sourceRef: { sessionId: 's1', reasonKind: 'blocked' } });
  assert.equal(route(turn, grantedFrame, now, undefined, sourceJudge).disposition, 'accept', 'a grant never bypasses the channel capability gate');
  const valueTradeoff: JudgeSnapshot = {
    ...sourceJudge,
    m10: { sufficiency: 'value_tradeoff', grounds: { analyzed: ['a', 'b'], impacts: ['impact'], missing: [] }, paths: [{ label: 'A', impact: 'x', grounds: ['g'] }, { label: 'B', impact: 'y', grounds: ['h'] }], recommendation: 'A', rationale: 'two paths' },
  };
  assert.equal(route(capable, grantedFrame, now, undefined, valueTradeoff).disposition, 'accept', 'value_tradeoff stays with the user even with a grant');
});

test('prototype-key preset values route without throwing or granting M10 source return', () => {
  const sourceJudge: JudgeSnapshot = {
    class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now',
    rationale: 'needs source analysis', origin: 'llm', intent: 'decision',
    m10: { sufficiency: 'source_analysis_required', grounds: { analyzed: ['known'], impacts: ['known impact'], missing: ['source-only analysis'] }, rationale: 'missing source grounds' },
    urgency: { immediate: false, evidence: [] },
  };
  const capable = req({ id: 'proto-preset', source: 'claude', sourceRef: { hookEventName: 'PermissionRequest', sessionId: 's1', toolName: 'Bash' } });
  for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const f: Frame = { ...frame, raw: { ...frame.raw, preset: key } };
    let allocation: any;
    assert.doesNotThrow(() => { allocation = route(capable, f, now, undefined, sourceJudge); }, key);
    assert.equal(allocation.disposition, 'accept', key + ' must not grant source return');
    assert.notEqual(allocation.reason, 'm10: source analysis required');
  }
});

test('signal priority 1 -> batch', () => {
  const a = route(req({ class: 'signal', priority: 1 }), frame, now);
  assert.equal(a.form, 'batch');
});

test('deadline alone is not urgent without A_hozo urgency evidence', () => {
  const a = route(req({ class: 'deadline', priority: 1 }), frame, now);
  assert.equal(a.form, 'defer');
  assert.equal(a.urgent, undefined);
});

test('A_hozo evidence-backed urgency makes a deadline now with its basis recorded', () => {
  const urgentJudge: JudgeSnapshot = {
    class: 'deadline', priority: 3, kind: 'decision', v: { disagreement: 0.6, monitor: 0.2, option: 0.2, risk: 0.6 }, form: 'now', rationale: 'urgent', origin: 'llm',
    intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['rollback path'], impacts: ['payment outage'], missing: [] }, rationale: 'sufficient grounds' },
    urgency: { immediate: true, evidence: ['线上支付不可用每分钟造成损失'] },
  };
  const a = route(req({ class: 'deadline', priority: 3 }), frame, now, undefined, urgentJudge);
  assert.equal(a.form, 'now');
  assert.equal(a.urgent, true);
  assert.match(a.reason, /urgent/);
  assert.deepEqual(a.urgentBasis, ['线上支付不可用每分钟造成损失']);
  // A judgment claiming urgency without concrete evidence is not urgent.
  const noEvidence: JudgeSnapshot = { ...urgentJudge, urgency: { immediate: true, evidence: [] } };
  const b = route(req({ class: 'deadline', priority: 1 }), frame, now, undefined, noEvidence);
  assert.equal(b.urgent, undefined);
});


test('quiet hours defer', () => {
  const f: Frame = { ...frame, quiet: [{ start: '00:00', end: '23:59', days: ['all'] }] };
  const a = route(req({ class: 'signal', priority: 1 }), f, now);
  assert.equal(a.form, 'defer');
  assert.match(a.reason, /quiet/);
  assert.ok(a.windowDate && a.windowDate > localYmd(now), 'a deferral made in an active window must promise a future window');
  const ds = allocationDeliveryState(a, f, now, false);
  assert.equal(ds.due, false);
  assert.equal(ds.kind, 'scheduled');
});

test('priority-floor and judge deferrals also promise a future window, not the current one', () => {
  const floorFrame: Frame = { ...frame, priorityRules: [{ class: 'signal', minPriority: 3 }] };
  const floored = route(req({ class: 'signal', priority: 1 }), floorFrame, now);
  assert.equal(floored.form, 'defer');
  assert.ok(floored.windowDate && floored.windowDate > localYmd(now));
  assert.equal(allocationDeliveryState(floored, floorFrame, now, false).kind, 'scheduled');
  const judgedDefer = route(req({ class: 'decide', priority: 2 }), frame, now, undefined, judged('defer'));
  assert.equal(judgedDefer.form, 'defer');
  assert.ok(judgedDefer.windowDate && judgedDefer.windowDate > localYmd(now));
  assert.equal(allocationDeliveryState(judgedDefer, frame, now, false).due, false);
});

test('batch allocations still use the current window while deferrals do not', () => {
  const a = route(req({ class: 'signal', priority: 1 }), frame, now);
  assert.equal(a.form, 'batch');
  assert.equal(a.windowDate, localYmd(now));
  assert.equal(allocationDeliveryState(a, frame, now, false).due, true);
});

test('weekly-only and empty-days windows still schedule the next occurrence', () => {
  const monday = new Date('2026-12-14T10:00:00+08:00');
  const weeklyFrame: Frame = {
    ...frame,
    windows: [{ id: 'mon', start: '09:00', end: '11:00', depth: 'deep', days: ['mon'] }],
    quiet: [{ start: '00:00', end: '23:59', days: ['all'] }],
  };
  const weekly = route(req({ class: 'signal', priority: 1 }), weeklyFrame, monday);
  assert.equal(weekly.form, 'defer');
  assert.equal(weekly.windowId, 'mon');
  assert.equal(weekly.windowDate, '2026-12-21', 'next weekly occurrence must be found beyond a 7-day search horizon');
  assert.equal(allocationDeliveryState(weekly, weeklyFrame, monday, false).kind, 'scheduled');
  const emptyDaysFrame: Frame = {
    ...frame,
    windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep', days: [] }],
    quiet: [{ start: '00:00', end: '23:59', days: ['all'] }],
  };
  const emptyDays = route(req({ class: 'signal', priority: 1 }), emptyDaysFrame, now);
  assert.equal(emptyDays.form, 'defer');
  assert.equal(emptyDays.windowId, 'w1');
  assert.equal(emptyDays.windowDate, '2026-12-12', 'empty days means every day; next occurrence is tomorrow because today already started');
  assert.equal(allocationDeliveryState(emptyDays, emptyDaysFrame, now, false).kind, 'scheduled');
});


test('investment reserve boosts low-priority signal', () => {
  const f: Frame = { ...frame, allocation: { reserve: { investment: 0.5 } } };
  const a = route(req({ class: 'signal', priority: 0 }), f, now, {
    deepUsed: 0, glanceUsed: 0, interruptionsLastHour: 0,
    byBucket: { exception: 0, monitor: 2, investment: 0 }, total: 2,
  });
  assert.equal(a.bucket, 'investment');
  assert.equal(a.form, 'batch');
  assert.match(a.reason, /reserve/);
});

test('investment reserve applies on a fresh day', () => {
  const f: Frame = { ...frame, allocation: { reserve: { investment: 0.1 } } };
  const a = route(req({ class: 'signal', priority: 0 }), f, now, {
    deepUsed: 0, glanceUsed: 0, interruptionsLastHour: 0,
    byBucket: { exception: 0, monitor: 0, investment: 0 }, total: 0,
  });
  assert.equal(a.form, 'batch');
});
test('below priority floor defers', () => {
  const f: Frame = { ...frame, priorityRules: [{ class: 'signal', minPriority: 3 }] };
  const a = route(req({ class: 'signal', priority: 1 }), f, now);
  assert.equal(a.form, 'defer');
  assert.match(a.reason, /priority floor/);
});

test('deep cap batches', () => {
  const f: Frame = { ...frame, budget: { deepPerDay: 1, glancePerDay: 20, interruptionsPerHour: 3 } };
  const a = route(req({ class: 'decide', priority: 2 }), f, now, {
    deepUsed: 1, glanceUsed: 0, interruptionsLastHour: 0,
    byBucket: { exception: 1, monitor: 0, investment: 0 }, total: 1,
  });
  assert.equal(a.form, 'batch');
  assert.match(a.reason, /deep cap/);
});

test('interruption cap batches', () => {
  const f: Frame = { ...frame, budget: { deepPerDay: 6, glancePerDay: 20, interruptionsPerHour: 0 } };
  const a = route(req({ class: 'signal', priority: 1 }), f, now, {
    deepUsed: 0, glanceUsed: 0, interruptionsLastHour: 1,
    byBucket: { exception: 1, monitor: 0, investment: 0 }, total: 1,
  });
  assert.equal(a.form, 'batch');
  assert.match(a.reason, /interruption cap/);
});


test('windowed allocation records a dated occurrence', () => {
  const a = route(req({ class: 'signal', priority: 1 }), frame, now);
  assert.equal(a.windowId, 'w1');
  assert.equal(a.windowDate, '2026-12-11');
});

test('non-urgent now records its active deep window and date', () => {
  const f: Frame = { ...frame, windows: [{ id: 'd1', start: '09:30', end: '11:00', depth: 'deep' }] };
  const a = route(req({}), f, now);
  assert.equal(a.form, 'now');
  assert.equal(a.windowId, 'd1');
  assert.equal(a.windowDate, '2026-12-11');
  assert.equal(a.urgent, undefined);
});

test('deadline in 48h does not bypass quiet', () => {
  const f: Frame = { ...frame, quiet: [{ start: '00:00', end: '23:59', days: ['all'] }] };
  const deadline = new Date(now.getTime() + 48 * 3600 * 1000).toISOString();
  const a = route(req({ class: 'signal', priority: 1, deadline }), f, now);
  assert.equal(a.form, 'defer');
});

test('A_hozo urgency evidence overrides quiet; a deadline alone follows quiet', () => {
  const f: Frame = { ...frame, quiet: [{ start: '00:00', end: '23:59', days: ['all'] }] };
  const deadline = new Date(now.getTime() + 1 * 3600 * 1000).toISOString();
  const alone = route(req({ class: 'signal', priority: 1, deadline }), f, now);
  assert.equal(alone.form, 'defer');
  assert.equal(alone.urgent, undefined);
  const urgentJudge: JudgeSnapshot = {
    class: 'signal', priority: 1, kind: 'decision', v: { disagreement: 0.1, monitor: 0.5, option: 0.1, risk: 0.5 }, form: 'now', rationale: 'urgent', origin: 'llm',
    intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'enough' },
    urgency: { immediate: true, evidence: ['服务中断仍在持续'] },
  };
  const a = route(req({ class: 'signal', priority: 1, deadline }), f, now, undefined, urgentJudge);
  assert.equal(a.form, 'now');
  assert.equal(a.urgent, true);
  assert.match(a.reason, /urgent/);
  assert.deepEqual(a.urgentBasis, ['服务中断仍在持续']);
});


test('judged defer overrides decide now', () => {
  const a = route(req({ class: 'decide', priority: 2 }), frame, now, undefined, judged('defer'));
  assert.equal(a.form, 'defer');
  assert.match(a.reason, /judge defer/);
});

test('judged batch overrides decide now', () => {
  const a = route(req({ class: 'decide', priority: 2 }), frame, now, undefined, judged('batch'));
  assert.equal(a.form, 'batch');
  assert.match(a.reason, /judge batch/);
});

test('judged now overrides signal batch', () => {
  const a = route(req({ class: 'signal', priority: 1 }), frame, now, undefined, judged('now', 'signal'));
  assert.equal(a.form, 'now');
  assert.match(a.reason, /judge now/);
});

test('decide prefers deep window', () => {
  const f2: Frame = { ...frame, windows: [
    { id: 'g1', start: '09:00', end: '10:00', depth: 'glance' },
    { id: 'd1', start: '09:30', end: '11:00', depth: 'deep' },
  ] };
  const a = route(req({ class: 'decide', priority: 1 }), f2, new Date('2026-12-11T08:00:00+08:00'));
  assert.equal(a.windowId, 'd1');
});

test('value/cost promotes a high-value judge defer to batch and records c_i/density', () => {
  const high = { ...judged('defer'), v: { disagreement: 1, monitor: 1, option: 1, risk: 1 } };
  const a = route(req({ kind: 'decision' }), frame, now, undefined, high);
  assert.equal(a.form, 'batch');
  assert.equal(a.reason, 'judge defer promoted: high value/cost');
  assert.equal(a.cost, 2.25);
  assert.equal(a.valueDensity, 1.778);
});

test('value/cost demotes a low-value judge batch to defer', () => {
  const low = { ...judged('batch'), v: { disagreement: 0.05, monitor: 0.05, option: 0.05, risk: 0.05 } };
  const a = route(req({}), frame, now, undefined, low);
  assert.equal(a.form, 'defer');
  assert.equal(a.reason, 'judge batch demoted: low value/cost');
  assert.ok((a.valueDensity ?? 1) < 0.35);
});

test('value/cost promotion still respects the glance budget', () => {
  const f: Frame = { ...frame, budget: { deepPerDay: 6, glancePerDay: 1, interruptionsPerHour: 3 } };
  const high = { ...judged('defer'), v: { disagreement: 1, monitor: 1, option: 1, risk: 1 } };
  const a = route(req({}), f, now, { deepUsed: 0, glanceUsed: 1, interruptionsLastHour: 0, byBucket: { exception: 1, monitor: 0, investment: 0 }, total: 1 }, high);
  assert.equal(a.form, 'defer');
  assert.equal(a.reason, 'value/cost promotion but glance cap');
});

test('low value/cost never removes an explicit judge now', () => {
  const low = { ...judged('now'), v: { disagreement: 0.05, monitor: 0.05, option: 0.05, risk: 0.05 } };
  const a = route(req({}), frame, now, undefined, low);
  assert.equal(a.form, 'now');
  assert.equal(a.reason, 'judge now');
  assert.ok((a.valueDensity ?? 1) < 0.35);
});

test('judge semantic boundary never rejects without a literal summary match', () => {
  const judgedNever = { ...judged('batch'), boundary: 'never' as const, boundaryItem: '情绪营销大于干货的技术推文' };
  const a = route(req({ summary: '标题写着震惊必看，但没有任何代码数据来源' }), frame, now, undefined, judgedNever);
  assert.equal(a.disposition, 'reject');
  assert.equal(a.visibility, 'absorbed');
  assert.equal(a.reason, 'matches never (human boundary)');
});

test('judge semantic boundary outOfScope becomes accepted no-attention without literal boundary text', () => {
  const judgedOut = { ...judged('now'), boundary: 'outOfScope' as const, boundaryItem: '纯通知' };
  const a = route(req({ summary: '今天的部署已全部完成，只是同步一下' }), frame, now, undefined, judgedOut);
  assert.equal(a.disposition, 'accept');
  assert.equal(a.visibility, 'absorbed');
  assert.equal(a.autonomy?.capability, 'self_heal');
  assert.equal(a.autonomy?.allowed, true);
  assert.equal(a.reason, 'matches outOfScope');
});

test('judge semantic boundary notManaged is never surfaced as a request', () => {
  const judgedNot = { ...judged('now'), boundary: 'notManaged' as const, boundaryItem: '家人 / 朋友私聊' };
  const a = route(req({ summary: '周末带点什么回家' }), frame, now, undefined, judgedNot);
  assert.equal(a.disposition, 'reject');
  assert.equal(a.visibility, 'absorbed');
  assert.equal(a.form, 'defer');
  assert.equal(a.reason, 'matches notManaged (human boundary)');
});

test('literal never remains a safety fallback when the judge returned another boundary', () => {
  const judgedOther = { ...judged('batch'), boundary: 'notManaged' as const };
  const a = route(req({ summary: '未 @ 我 的群消息：有人发了一个链接' }), frame, now, undefined, judgedOther);
  assert.equal(a.disposition, 'reject');
  assert.equal(a.reason, 'matches never (human boundary)');
});

test('a literal outOfScope match still works when the judge omits boundary', () => {
  const a = route(req({ summary: '纯通知：服务正常' }), frame, now, undefined, judged('now'));
  assert.equal(a.disposition, 'accept');
  assert.equal(a.visibility, 'absorbed');
  assert.equal(a.reason, 'matches outOfScope');
});
