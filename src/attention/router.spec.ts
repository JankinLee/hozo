import { test } from 'node:test';
import assert from 'node:assert/strict';
import { route as routeImpl } from './core/router.js';
import { EMPTY_AUTONOMY_CALIBRATION } from './core/types.js';
const route = (request: any, frame: any, now?: any, spend?: any, judged?: any) => routeImpl(request, frame, now, spend, judged, EMPTY_AUTONOMY_CALIBRATION);
import type { AttentionRequest, Frame, JudgeSnapshot } from './core/types.js';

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

test('trusted LLM-judged outcome -> absorb', () => {
  const a = route(req({ class: 'outcome' }), frame, now, undefined, { ...judged('defer'), class: 'outcome', kind: 'status' });
  assert.equal(a.disposition, 'absorb');
  assert.equal(a.release, 'n/a', 'outcome absorb is low_risk_decide, not a self_heal release signal');
  assert.equal(a.visibility, 'absorbed');
  assert.equal(a.form, 'defer');
});

test('decide priority 2 -> now', () => {
  const a = route(req({ priority: 2 }), frame, now);
  assert.equal(a.form, 'now');
  assert.equal(a.disposition, 'accept');
});

test('signal priority 1 -> batch', () => {
  const a = route(req({ class: 'signal', priority: 1 }), frame, now);
  assert.equal(a.form, 'batch');
});

test('deadline -> now', () => {
  const a = route(req({ class: 'deadline', priority: 1 }), frame, now);
  assert.equal(a.form, 'now');
});


test('quiet hours defer', () => {
  const f: Frame = { ...frame, quiet: [{ start: '00:00', end: '23:59', days: ['all'] }] };
  const a = route(req({ class: 'signal', priority: 1 }), f, now);
  assert.equal(a.form, 'defer');
  assert.match(a.reason, /quiet/);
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

test('deadline in 1h overrides quiet', () => {
  const f: Frame = { ...frame, quiet: [{ start: '00:00', end: '23:59', days: ['all'] }] };
  const deadline = new Date(now.getTime() + 1 * 3600 * 1000).toISOString();
  const a = route(req({ class: 'signal', priority: 1, deadline }), f, now);
  assert.equal(a.form, 'now');
  assert.equal(a.urgent, true);
  assert.match(a.reason, /urgent/);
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
