import test from 'node:test';
import assert from 'node:assert/strict';
import { dueSentinels } from './sentinels.js';
import { listDozingCatReviewQueue } from './dozing-cat-library.js';
import type { LedgerEvent } from '../core/types.js';

const now = new Date('2026-12-18T16:30:00+08:00');
const old = new Date(now.getTime() - 4 * 86_400_000).toISOString();

function deferred(id: string, at = old, until?: string): LedgerEvent[] {
  return [
    { kind: 'request_received', at, request: { id, source: 'claude', summary: 'x', class: 'signal', priority: 1 } },
    { kind: 'allocation', at, allocation: { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], reason: 'quiet', decidedAt: at, cutRef: 'cut:' + id + ':1' } },
    { kind: 'distinction', at, distinction: { id: 'cut:' + id + ':1', requestId: id, at, cut: 'allocation', frameRef: 'work@1', inside: [], outside: [], assumptions: [], withheld: [], basis: 'rule', cutR: { inside: [], outside: [], withheld: [], basis: [] }, cutI: { inside: [], outside: [], withheld: [], basis: [] }, cutJ: { inside: [], outside: [], withheld: [], basis: [] }, cutH: { inside: [], outside: [], withheld: [], basis: [] } } },
    { kind: 'defer', at, requestId: id, reason: 'quiet', ...(until ? { until } : {}) },
  ];
}

test('debt sentinel fires for old deferred items', () => {
  const due = dueSentinels([...deferred('r1'), ...deferred('r2'), ...deferred('r3')], now);
  const debt = due.find(r => r.id.startsWith('sentinel:debt:'));
  assert.ok(debt);
  assert.equal(debt?.bucket, 'investment');
  assert.equal(debt?.class, 'signal');
});

test('debt sentinel fires for a single item older than 3 days even when the median is young', () => {
  const young = new Date(now.getTime() - 86_400_000).toISOString();
  const due = dueSentinels([...deferred('old-one'), ...deferred('young-a', young), ...deferred('young-b', young)], now);
  const debt = due.find(r => r.id.startsWith('sentinel:debt:'));
  assert.ok(debt, 'one old debt item is not hidden by a young median');
  assert.match(debt!.summary, /最老 4\.0 天/);
});

test('debt sentinel excludes true technical errors and promised returns, but counts user-deferred errors', () => {
  const markError = (e: LedgerEvent): LedgerEvent => e.kind === 'request_received' ? ({ ...e, request: { ...e.request, kind: 'error' } } as LedgerEvent) : e;
  const techPaused: LedgerEvent[] = deferred('err-tech', old).filter(e => e.kind !== 'defer').map(markError);
  assert.equal(dueSentinels(techPaused, now).some(r => r.id.startsWith('sentinel:debt:')), false, 'Hozo-paused technical error is not debt');
  const userDeferredErr: LedgerEvent[] = deferred('err-deferred', old).map(markError);
  assert.ok(dueSentinels(userDeferredErr, now).some(r => r.id.startsWith('sentinel:debt:')), 'a user-deferred error is still deferredByUser and counts as debt');
  const dueSoon = new Date(now.getTime() - 3600_000).toISOString();
  const future = new Date(now.getTime() + 2 * 86_400_000).toISOString();
  const promised = [...deferred('due-promise', old, dueSoon), ...deferred('future-promise', old, future)];
  assert.equal(dueSentinels(promised, now).some(r => r.id.startsWith('sentinel:debt:')), false, 'items with a valid return promise are not debt');
});

test('debt sentinel follows surface integrity gates and ignores unauthorized a_attn closure', () => {
  const missingRequest = deferred('missing-req').filter(e => e.kind !== 'request_received');
  assert.equal(dueSentinels(missingRequest, now).some(r => r.id.startsWith('sentinel:debt:')), false, 'missing-request needsRepair is not debt');
  const invalidVisibility: LedgerEvent[] = deferred('bad-vis').map(e => e.kind === 'allocation' ? ({ ...e, allocation: { ...e.allocation, visibility: 'weird' } } as unknown as LedgerEvent) : e);
  assert.equal(dueSentinels(invalidVisibility, now).some(r => r.id.startsWith('sentinel:debt:')), false, 'invalid allocation fields are not debt');
  const unauthorized: LedgerEvent[] = [...deferred('unauth-deferred'), { kind: 'resolution', at: old, resolution: { id: 'res-unauth', requestId: 'unauth-deferred', verb: 'allow_once', by: 'a_attn', capability: 'dsh.approval', status: 'succeeded', attempt: 1, idempotencyKey: 'k-unauth', at: old, receipt: { at: old, source: 'dsh', outcome: 'allowed-once' }, authorization: { level: 3, capability: 'dsh.approval', allowed: false } } } as any];
  assert.ok(dueSentinels(unauthorized, now).some(r => r.id.startsWith('sentinel:debt:')), 'unauthorized a_attn success does not close deferred debt');
});

test('debt age for user-deferred items starts at the latest defer; Hozo-paused uses allocation time', () => {
  const fresh = new Date(now.getTime() - 86_400_000).toISOString();
  const freshEvents: LedgerEvent[] = deferred('fresh-defer').map(e => e.kind === 'defer' ? ({ ...e, at: fresh } as LedgerEvent) : e);
  assert.equal(dueSentinels(freshEvents, now).some(r => r.id.startsWith('sentinel:debt:')), false, 'a fresh defer resets the debt age');
  const pausedOld = deferred('paused-old').filter(e => e.kind !== 'defer');
  assert.ok(dueSentinels(pausedOld, now).some(r => r.id.startsWith('sentinel:debt:')), 'an old Hozo-paused item remains debt');
});

test('debt sentinel skips handled, held and urgent-focus items while keeping deferred debt', () => {
  const base = deferred('m');
  const res = { kind: 'resolution', at: old, resolution: { id: 'res-m', requestId: 'm', verb: 'allow_once', by: 'a_attn', capability: 'dsh.approval', status: 'succeeded', attempt: 1, idempotencyKey: 'k-m', at: old, authorization: { level: 3, capability: 'dsh.approval', allowed: true } } } as any;
  const handled: LedgerEvent[] = [...base.slice(0, 3), res, base[3]];
  assert.equal(dueSentinels(handled, now).some(r => r.id.startsWith('sentinel:debt:')), false, 'authorized a_attn handled stays handled even with a later user defer');
  const held: LedgerEvent[] = deferred('held-x').map(e => e.kind === 'allocation' ? ({ ...e, allocation: { ...e.allocation, reason: 'A_attn unavailable: judge/prepare not configured' } } as unknown as LedgerEvent) : e);
  assert.equal(dueSentinels(held, now).some(r => r.id.startsWith('sentinel:debt:')), false, 'legacy held/unavailable is excluded from the surface and from debt');
  const urgent: LedgerEvent[] = deferred('urgent-paused').filter(e => e.kind !== 'defer').map(e => e.kind === 'allocation' ? ({ ...e, allocation: { ...e.allocation, urgent: true } } as LedgerEvent) : e);
  assert.equal(dueSentinels(urgent, now).some(r => r.id.startsWith('sentinel:debt:')), false, 'urgent form=defer without a user defer is focus, not debt');
});

test('notManaged sentinel judge audit counts for the 24h throttle', () => {
  const events: LedgerEvent[] = [
    ...deferred('r1'), ...deferred('r2'), ...deferred('r3'),
    { kind: 'judge', at: new Date(now.getTime() - 3600_000).toISOString(), requestId: 'sentinel:debt:2026-12-18', judged: {} as any },
  ];
  assert.equal(dueSentinels(events, now).some(r => r.id.startsWith('sentinel:debt:')), false);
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

test('Dozing-cat review reminder fires only when cards are due and waits a week after received or audited reminders', () => {
  const beforeDue = new Date('2027-01-12T09:00:00+08:00');
  assert.equal(dueSentinels([], beforeDue).some(r => r.id.startsWith('sentinel:dozing-cat-review:')), false, 'upcoming reviews are not due yet');

  const dueNow = new Date('2027-01-13T09:00:00+08:00');
  const dueCards = listDozingCatReviewQueue(dueNow, 0).filter(item => item.state === 'due');
  assert.ok(dueCards.length > 0, 'the bundled cards have a review date on 2027-01-13');
  const earliest = dueCards.map(item => item.reviewAt).sort()[0];
  const first = dueSentinels([], dueNow).find(r => r.id.startsWith('sentinel:dozing-cat-review:'));
  assert.ok(first, 'due cards generate one review reminder candidate');
  assert.equal(first?.id, 'sentinel:dozing-cat-review:2027-01-13');
  assert.equal(first?.source, 'sentinel');
  assert.equal(first?.class, 'decide');
  assert.equal(first?.priority, 1);
  assert.equal(first?.kind, 'decision');
  assert.equal(first?.bucket, 'investment');
  assert.equal(first?.receivedAt, dueNow.toISOString());
  assert.match(String(first?.summary), new RegExp('Dozing-cat 复审：' + dueCards.length + ' 张卡已到期'));
  assert.match(String(first?.summary), new RegExp('最早 ' + earliest));
  assert.match(String(first?.summary), /需人工复核，不自动改卡/);

  const received: LedgerEvent[] = [
    { kind: 'request_received', at: '2027-01-13T02:00:00.000Z', request: { id: 'sentinel:dozing-cat-review:2027-01-13', source: 'sentinel', summary: 'x', class: 'decide', priority: 1, receivedAt: '2027-01-13T01:00:00.000Z' } },
  ];
  assert.equal(dueSentinels(received, new Date('2027-01-15T09:00:00+08:00')).some(r => r.id.startsWith('sentinel:dozing-cat-review:')), false, 'received reminder throttles the next 7 days');
  assert.ok(dueSentinels(received, new Date('2027-01-21T09:00:00+08:00')).some(r => r.id.startsWith('sentinel:dozing-cat-review:')), 'still-due cards remind again after the weekly throttle');

  const judgeAudit: LedgerEvent[] = [
    { kind: 'judge', at: '2027-01-13T02:00:00.000Z', requestId: 'sentinel:dozing-cat-review:2027-01-13', judged: {} as any },
  ];
  assert.equal(dueSentinels(judgeAudit, new Date('2027-01-15T09:00:00+08:00')).some(r => r.id.startsWith('sentinel:dozing-cat-review:')), false, 'notManaged Judge audit throttles the same sentinel');
  assert.ok(dueSentinels(judgeAudit, new Date('2027-01-21T09:00:00+08:00')).some(r => r.id.startsWith('sentinel:dozing-cat-review:')), 'audit throttle expires after a week');
});
