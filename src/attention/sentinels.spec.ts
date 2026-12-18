import test from 'node:test';
import assert from 'node:assert/strict';
import { dueSentinels } from './sentinels.js';
import type { LedgerEvent } from './core/types.js';

const now = new Date('2026-12-18T16:30:00+08:00');
const old = new Date(now.getTime() - 4 * 86_400_000).toISOString();

function deferred(id: string): LedgerEvent[] {
  return [
    { kind: 'request_received', at: old, request: { id, source: 'claude', summary: 'x', class: 'signal', priority: 1 } },
    { kind: 'allocation', at: old, allocation: { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], reason: 'quiet', decidedAt: old, cutRef: 'cut:' + id + ':1' } },
    { kind: 'distinction', at: old, distinction: { id: 'cut:' + id + ':1', requestId: id, at: old, cut: 'allocation', frameRef: 'work@1', inside: [], outside: [], assumptions: [], withheld: [], basis: 'rule', cutR: { inside: [], outside: [], withheld: [], basis: [] }, cutI: { inside: [], outside: [], withheld: [], basis: [] }, cutJ: { inside: [], outside: [], withheld: [], basis: [] }, cutH: { inside: [], outside: [], withheld: [], basis: [] } } },
    { kind: 'defer', at: old, requestId: id, reason: 'quiet' },
  ];
}

test('debt sentinel fires for old deferred items', () => {
  const due = dueSentinels([...deferred('r1'), ...deferred('r2'), ...deferred('r3')], now);
  const debt = due.find(r => r.id.startsWith('sentinel:debt:'));
  assert.ok(debt);
  assert.equal(debt?.bucket, 'investment');
  assert.equal(debt?.class, 'signal');
});

test('debt sentinel does not repeat within 24h', () => {
  const events: LedgerEvent[] = [
    ...deferred('r1'), ...deferred('r2'), ...deferred('r3'),
    { kind: 'request_received', at: new Date(now.getTime() - 3600_000).toISOString(), request: { id: 'sentinel:debt:2026-12-18', source: 'sentinel', summary: 'x', class: 'signal', priority: 1, receivedAt: new Date(now.getTime() - 3600_000).toISOString() } },
  ];
  assert.equal(dueSentinels(events, now).some(r => r.id.startsWith('sentinel:debt:')), false);
});

test('asset review fires on Friday and then waits a week', () => {
  const first = dueSentinels([], now).find(r => r.id.startsWith('sentinel:asset-review:'));
  assert.ok(first);
  assert.equal(first?.bucket, 'investment');
  const events: LedgerEvent[] = [
    { kind: 'request_received', at: new Date(now.getTime() - 3600_000).toISOString(), request: { id: 'sentinel:asset-review:2026-12-18', source: 'sentinel', summary: 'x', class: 'decide', priority: 1, receivedAt: new Date(now.getTime() - 3600_000).toISOString() } },
  ];
  assert.equal(dueSentinels(events, now).some(r => r.id.startsWith('sentinel:asset-review:')), false);
});

test('asset review does not fire midweek', () => {
  const monday = new Date('2026-12-14T16:30:00+08:00');
  assert.equal(dueSentinels([], monday).some(r => r.id.startsWith('sentinel:asset-review:')), false);
});
