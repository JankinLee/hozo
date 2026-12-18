import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bucketOf, canDeliver, computeSpend, isQuiet, priorityFloor, underrepresented } from './core/budget.js';
import type { Allocation, AttentionRequest, Frame, LedgerEvent } from './core/types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [],
  outOfScope: [], never: [], notManaged: [], windows: [], raw: {},
  quiet: [{ start: '22:00', end: '08:30', days: ['all'] }],
  budget: { deepPerDay: 1, glancePerDay: 2, interruptionsPerHour: 1 },
  priorityRules: [{ class: 'signal', minPriority: 2 }],
};

function req(partial: Partial<AttentionRequest>): AttentionRequest {
  return { id: 'r1', source: 'test', summary: 'x', class: 'decide', priority: 2, ...partial };
}

test('quiet handles overnight', () => {
  assert.equal(isQuiet(frame, new Date('2026-12-13T23:00:00+08:00')), true);
  assert.equal(isQuiet(frame, new Date('2026-12-13T07:00:00+08:00')), true);
  assert.equal(isQuiet(frame, new Date('2026-12-13T12:00:00+08:00')), false);
});

test('priority floor and bucket', () => {
  assert.equal(priorityFloor(frame, req({ class: 'signal', priority: 1 })), 2);
  assert.equal(bucketOf(req({ class: 'decide' })), 'exception');
  assert.equal(bucketOf(req({ class: 'outcome', priority: 0 })), 'monitor');
  assert.equal(bucketOf(req({ class: 'signal', priority: 0 })), 'investment');
  assert.equal(bucketOf(req({ class: 'decide', bucket: 'investment' })), 'investment');
});

test('reserve share is underrepresented below the floor', () => {
  const f: Frame = { ...frame, allocation: { reserve: { exception: 0.5 } } };
  const spend = { deepUsed: 0, glanceUsed: 0, interruptionsLastHour: 0, byBucket: { exception: 0, monitor: 2, investment: 0 }, total: 2 };
  assert.equal(underrepresented(f, spend, 'exception'), true);
  assert.equal(underrepresented(f, { ...spend, byBucket: { exception: 2, monitor: 0, investment: 0 } }, 'exception'), false);
  assert.equal(underrepresented(f, { ...spend, total: 0 }, 'exception'), false);
});



test('reserve protects investment slots from exception', () => {
  const now = new Date();
  const at = now.toISOString();
  const f: Frame = { ...frame, budget: { deepPerDay: 4, glancePerDay: 20, interruptionsPerHour: 10 }, allocation: { reserve: { investment: 0.25 } } };
  const events: LedgerEvent[] = [
    { kind: 'delivery', at, requestId: 'r1', form: 'now' },
    { kind: 'delivery', at, requestId: 'r2', form: 'now' },
    { kind: 'delivery', at, requestId: 'r3', form: 'now' },
  ];
  assert.equal(canDeliver(events, f, 'now', now, 'exception').ok, false);
  assert.equal(canDeliver(events, f, 'now', now, 'investment').ok, true);
  assert.equal(canDeliver([...events, { kind: 'delivery', at, requestId: 'r4', form: 'now' }], f, 'now', now, 'investment').ok, false);
});
test('canDeliver enforces deep, glance and interruption caps', () => {
  const at = '2026-12-13T10:00:00+08:00';
  const now = new Date('2026-12-13T10:30:00+08:00');
  const oneNow: LedgerEvent[] = [{ kind: 'delivery', at, requestId: 'r1', form: 'now' }];
  assert.equal(canDeliver([], frame, 'now', now).ok, true);
  assert.equal(canDeliver(oneNow, frame, 'now', now).ok, false);
  assert.equal(canDeliver(oneNow, frame, 'defer', now).ok, true);
  const fullGlance: LedgerEvent[] = [
    { kind: 'delivery', at, requestId: 'r1', form: 'batch' },
    { kind: 'delivery', at, requestId: 'r2', form: 'batch' },
  ];
  assert.equal(canDeliver(fullGlance, frame, 'batch', now).ok, false);
  const f2: Frame = { ...frame, budget: { deepPerDay: 10, glancePerDay: 20, interruptionsPerHour: 1 } };
  assert.equal(canDeliver(oneNow, f2, 'now', now).ok, false);
});
test('computeSpend counts today only', () => {
  const alloc = (id: string, form: 'now' | 'batch', at: string, bucket: 'exception' | 'monitor' | 'investment'): Allocation => ({
    requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form,
    priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], bucket, reason: 'x', decidedAt: at,
  });
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: 't', allocation: alloc('r1', 'now', '2026-12-13T10:00:00+08:00', 'exception') },
    { kind: 'allocation', at: 't', allocation: alloc('r2', 'batch', '2026-12-13T10:05:00+08:00', 'monitor') },
    { kind: 'delivery', at: '2026-12-13T10:00:00+08:00', requestId: 'r1', form: 'now' },
    { kind: 'delivery', at: '2026-12-13T10:05:00+08:00', requestId: 'r2', form: 'batch' },
    { kind: 'delivery', at: '2026-12-12T10:00:00+08:00', requestId: 'r3', form: 'now' },
  ];
  const spend = computeSpend(events, frame, new Date('2026-12-13T10:30:00+08:00'));
  assert.equal(spend.total, 2);
  assert.equal(spend.deepUsed, 1);
  assert.equal(spend.glanceUsed, 1);
  assert.equal(spend.interruptionsLastHour, 1);
  assert.equal(spend.byBucket.monitor, 1);
});

test('interruptionsLastHour counts deliveries across midnight', () => {
  const events: LedgerEvent[] = [
    { kind: 'delivery', at: '2026-12-13T23:50:00+08:00', requestId: 'r1', form: 'now' },
    { kind: 'delivery', at: '2026-12-13T23:55:00+08:00', requestId: 'r2', form: 'now' },
    { kind: 'delivery', at: '2026-12-13T23:58:00+08:00', requestId: 'r3', form: 'now' },
  ];
  const f: Frame = { ...frame, budget: { deepPerDay: 10, glancePerDay: 20, interruptionsPerHour: 1 } };
  const now = new Date('2026-12-14T00:30:00+08:00');
  const spend = computeSpend(events, f, now);
  assert.equal(spend.total, 0);
  assert.equal(spend.interruptionsLastHour, 3);
  assert.equal(canDeliver(events, f, 'now', now).ok, false);
  assert.equal(canDeliver(events, f, 'now', new Date('2026-12-13T23:59:00+08:00')).ok, false);
});
