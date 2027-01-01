import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReport, renderReport } from './report.js';
import { heldState } from '../application/held.js';
import type { Frame, LedgerEvent } from './types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: { reviewDue: '2026-12-20' },
};

function cutEvent(id: string, at: string): LedgerEvent {
  return { kind: 'distinction', at, distinction: { id: 'cut:' + id + ':1', requestId: id, at, cut: 'allocation', frameRef: 'work@1', inside: [], outside: [], assumptions: [], withheld: [], basis: 'rule', cutR: { inside: [], outside: [], withheld: [], basis: [] }, cutI: { inside: [], outside: [], withheld: [], basis: [] }, cutJ: { inside: [], outside: [], withheld: [], basis: [] }, cutH: { inside: [], outside: [], withheld: [], basis: [] } } };
}

test('report windows sources buckets and debt', () => {
  const events: LedgerEvent[] = [
    { kind: 'request_received', at: '2026-12-13T10:00:00+08:00', request: { id: 'r1', source: 'a', summary: 'A', class: 'decide', priority: 1 } },
    { kind: 'request_received', at: '2026-12-12T10:00:00+08:00', request: { id: 'r2', source: 'b', summary: 'B', class: 'signal', priority: 1 } },
    { kind: 'request_received', at: '2026-11-01T10:00:00+08:00', request: { id: 'old', source: 'a', summary: 'old', class: 'signal', priority: 1 } },
    { kind: 'allocation', at: '2026-12-13T10:01:00+08:00', allocation: { requestIds: ['r1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], bucket: 'exception', revision: 1, reason: 'decide', decidedAt: '2026-12-13T10:01:00+08:00' } },
    { kind: 'allocation', at: '2026-12-12T10:01:00+08:00', allocation: { requestIds: ['r2'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], bucket: 'investment', revision: 1, reason: 'quiet', decidedAt: '2026-12-12T10:01:00+08:00', cutRef: 'cut:r2:1' } },
    cutEvent('r2', '2026-12-12T10:01:00+08:00'),
    { kind: 'surfaced', at: '2026-12-13T10:02:00+08:00', requestId: 'r1' },
    { kind: 'delivery', at: '2026-12-13T10:10:00+08:00', requestId: 'r1', form: 'now' },
    { kind: 'defer', at: '2026-12-12T10:05:00+08:00', requestId: 'r2' },
  ];
  const report = buildReport(events, frame, 7, new Date('2026-12-14T12:00:00+08:00'));
  assert.equal(report.days, 7);
  assert.equal(report.received, 2);
  assert.equal(report.delivered, 1);
  assert.equal(report.deferred, 1);
  assert.equal(report.debt.count, 1);
  assert.deepEqual(report.bySource.map(s => [s.source, s.received, s.delivered]), [['a', 1, 1], ['b', 1, 0]]);
  assert.deepEqual(report.byBucket.map(b => [b.bucket, b.accepted, b.delivered]), [['exception', 1, 1], ['investment', 1, 0]]);
  assert.equal(report.daily.length, 7);
  const day = report.daily.find(d => d.date === '2026-12-13');
  assert.ok(day);
  assert.equal(day?.received, 1);
  assert.equal(day?.delivered, 1);
  assert.match(renderReport(report), /hozo report/);
  assert.match(renderReport(report), /frame work@1/);
});

test('report debt excludes held/legacy-unavailable ids supplied by the caller', () => {
  const frame2: Frame = { ...frame, windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }] };
  const at = '2026-12-13T10:01:00+08:00';
  const alloc = (id: string, form: 'now' | 'defer', reason: string): LedgerEvent => ({ kind: 'allocation', at, allocation: { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form, priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], bucket: 'exception', revision: 1, reason, decidedAt: at, cutRef: 'cut:' + id + ':1' } });
  const events: LedgerEvent[] = [
    { kind: 'request_received', at, request: { id: 'normal-deferred', source: 'a', summary: 'normal', class: 'signal', priority: 1 } },
    { kind: 'request_received', at, request: { id: 'legacy-held', source: 'a', summary: 'legacy held', class: 'signal', priority: 1 } },
    alloc('normal-deferred', 'now', 'judge now'),
    alloc('legacy-held', 'defer', 'A_attn unavailable: judge/prepare not configured'),
    cutEvent('normal-deferred', at),
    cutEvent('legacy-held', at),
    { kind: 'defer', at: '2026-12-13T10:02:00+08:00', requestId: 'normal-deferred', reason: 'later' },
    { kind: 'defer', at: '2026-12-13T10:02:00+08:00', requestId: 'legacy-held', reason: 'later' },
  ];
  const now = new Date('2026-12-14T12:00:00+08:00');
  const raw = buildReport(events, frame2, 7, now);
  assert.equal(raw.debt.count, 2, 'without held ids both allocations look like debt');
  const rep = buildReport(events, frame2, 7, now, heldState(events).ids);
  assert.equal(rep.debt.count, 1, 'held legacy-unavailable row is excluded from debt');
  assert.match(renderReport(rep), /debt: 1 item\(s\)/);
});

test('report debt uses the same classifier as the surface (pausedByHozo + deferredByUser)', () => {
  const frame2: Frame = { ...frame, windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }] };
  const alloc = (id: string, form: 'now' | 'defer', at: string): LedgerEvent => ({ kind: 'allocation', at, allocation: { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form, priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], bucket: 'exception', revision: 1, reason: 'x', decidedAt: at, cutRef: 'cut:' + id + ':1' } });
  const events: LedgerEvent[] = [
    { kind: 'request_received', at: '2026-12-13T10:00:00+08:00', request: { id: 'now-deferred', source: 'a', summary: 'now-deferred', class: 'signal', priority: 1 } },
    { kind: 'request_received', at: '2026-12-13T10:00:00+08:00', request: { id: 'auto-paused', source: 'a', summary: 'auto-paused', class: 'signal', priority: 1 } },
    { kind: 'request_received', at: '2026-12-13T10:00:00+08:00', request: { id: 'ignored', source: 'a', summary: 'ignored', class: 'signal', priority: 1 } },
    alloc('now-deferred', 'now', '2026-12-13T10:01:00+08:00'),
    alloc('auto-paused', 'defer', '2026-12-13T10:01:00+08:00'),
    alloc('ignored', 'defer', '2026-12-13T10:01:00+08:00'),
    cutEvent('now-deferred', '2026-12-13T10:01:00+08:00'),
    cutEvent('auto-paused', '2026-12-13T10:01:00+08:00'),
    cutEvent('ignored', '2026-12-13T10:01:00+08:00'),
    { kind: 'defer', at: '2026-12-13T10:02:00+08:00', requestId: 'now-deferred', reason: 'later' },
    { kind: 'ignore', at: '2026-12-13T10:02:00+08:00', requestId: 'ignored' },
  ];
  const rep = buildReport(events, frame2, 7, new Date('2026-12-14T12:00:00+08:00'));
  assert.equal(rep.debt.count, 2, 'form=now+user defer and form=defer paused both count; ignored does not');
  assert.match(renderReport(rep), /debt: 2 item\(s\)/);
});
