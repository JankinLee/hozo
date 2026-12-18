import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from './core/metrics.js';
import type { LedgerEvent } from './core/types.js';
import { buildDistinction } from './core/distinction.js';

const testFrame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} } as any;
function withCuts(events: LedgerEvent[]): LedgerEvent[] {
  const out: LedgerEvent[] = [];
  for (const e of events) {
    if (e.kind !== 'allocation') { out.push(e); continue; }
    const a = { ...e.allocation };
    const req = { id: a.requestIds[0], source: 'test', summary: 'x', class: 'decide', priority: a.priority } as any;
    const d = buildDistinction(req, testFrame, a, 'rule');
    a.cutRef = d.id;
    out.push({ ...e, allocation: a }, { kind: 'distinction', at: e.at, distinction: d });
  }
  return out;
}

const base = { requestIds: ['r1'], disposition: 'accept' as const, release: 'wait' as const, execution: 'n/a' as const, form: 'now' as const, priority: 2, visibility: 'surfaced' as const, mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: '2026-12-12T10:00:00Z' };

test('summarize counts and median re-entry', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: 't', allocation: base },
    { kind: 'prepared', at: '2026-12-12T10:00:00Z', requestId: 'r1', prepared: { requestId: 'r1', kind: 'decision_brief', content: 'x', createdAt: '2026-12-12T10:00:00Z' } },
    { kind: 'surfaced', at: '2026-12-12T10:00:00Z', requestId: 'r1' },
    { kind: 'delivery', at: '2026-12-12T10:30:00Z', requestId: 'r1', form: 'now', edited: true },
  ];
  const m = summarize(withCuts(events));
  assert.equal(m.allocations, 1);
  assert.equal(m.prepared, 1);
  assert.equal(m.delivered, 1);
  assert.equal(m.edited, 1);
  assert.equal(m.surfaced, 1);
  assert.equal(m.unacted, 0);
  assert.equal(Math.round(m.medianReentryMinutes ?? -1), 30);
});

test('resurface reopens pending', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: 't', allocation: base },
    { kind: 'defer', at: 't', requestId: 'r1' },
    { kind: 'resurface', at: 't', requestId: 'r1' },
  ];
  assert.equal(summarize(withCuts(events)).pending, 1);
});

test('latest allocation revision wins', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: 't', allocation: { ...base, revision: 1 } },
    { kind: 'allocation', at: 't', allocation: { ...base, revision: 2, disposition: 'reject', form: 'defer' } },
  ];
  assert.equal(summarize(withCuts(events)).pending, 0);
});

test('allocation revisions count once', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: 't', allocation: { ...base, revision: 1 } },
    { kind: 'allocation', at: 't', allocation: { ...base, revision: 2, form: 'batch' } },
  ];
  assert.equal(summarize(withCuts(events)).allocations, 1);
});


test('form defer is not pending until resurfaced', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: 't', allocation: { ...base, form: 'defer' } },
  ];
  assert.equal(summarize(withCuts(events)).pending, 0);
  const reopened: LedgerEvent[] = [...events, { kind: 'resurface', at: 't', requestId: 'r1' }];
  assert.equal(summarize(withCuts(reopened)).pending, 1);
});
test('pending excludes delivered and deferred', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: 't', allocation: base },
    { kind: 'allocation', at: 't', allocation: { ...base, requestIds: ['r2'] } },
    { kind: 'defer', at: 't', requestId: 'r1' },
  ];
  assert.equal(summarize(withCuts(events)).pending, 1);
});

test('acted supersedes a same-request legacy delivery without double counting', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: 't', allocation: base },
    { kind: 'surfaced', at: '2026-12-12T10:00:00Z', requestId: 'r1' },
    { kind: 'delivery', at: '2026-12-12T10:00:00Z', requestId: 'r1', form: 'now', edited: true },
    { kind: 'acted', at: '2026-12-12T10:30:00Z', requestId: 'r1', form: 'now', edited: true },
  ];
  const m = summarize(withCuts(events));
  assert.equal(m.edited, 1);
  assert.equal(Math.round(m.medianReentryMinutes ?? -1), 30);
  assert.equal(m.delivered, 1);
});

test('acted after window-arrival delivery drives edited and reentry', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: 't', allocation: base },
    { kind: 'surfaced', at: '2026-12-12T10:00:00Z', requestId: 'r1' },
    { kind: 'delivery', at: '2026-12-12T10:00:00Z', requestId: 'r1', form: 'now', windowArrival: true },
    { kind: 'acted', at: '2026-12-12T10:30:00Z', requestId: 'r1', form: 'now', edited: true },
  ];
  const m = summarize(withCuts(events));
  assert.equal(m.edited, 1);
  assert.equal(Math.round(m.medianReentryMinutes ?? -1), 30);
  assert.equal(m.pending, 0);
  assert.equal(m.unacted, 0);
});

test('surfaced without action counts as unacted', () => {
  const events: LedgerEvent[] = [
    { kind: 'allocation', at: 't', allocation: base },
    { kind: 'surfaced', at: '2026-12-12T10:00:00Z', requestId: 'r1' },
  ];
  const m = summarize(withCuts(events));
  assert.equal(m.surfaced, 1);
  assert.equal(m.unacted, 1);
  assert.equal(m.medianReentryMinutes, null);
});

