import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { attachDistinction } from './distinction.js';
import { isLocalYmd, localYmd } from './surface-state.js';
import { surfacePayload, surfaceCounts } from '../transport/ui-read-model.js';
import type { Allocation, AttentionRequest, Distinction, Frame, ResolutionRecord } from './types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [],
  windows: [{ id: 'deep', start: '09:00', end: '11:00', depth: 'deep', days: ['all'] }],
  priorityRules: [], raw: {},
};

function freshLedger(): Ledger {
  return new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-surface-state-')), 'l.jsonl'));
}

function req(id: string, partial: Partial<AttentionRequest> = {}): AttentionRequest {
  return { id, source: 'test', summary: id, class: 'decide', priority: 2, receivedAt: '2026-12-16T00:00:00.000Z', ...partial };
}

function baseAlloc(id: string, partial: Partial<Allocation> = {}): Allocation {
  return {
    requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2,
    visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'test', revision: 1, decidedAt: '2026-12-16T00:00:00.000Z', ...partial,
  };
}

/** Append request + allocation with a valid distinction (so it is classifiable). */
function unit(ledger: Ledger, id: string, partial: Partial<Allocation> = {}, requestPartial: Partial<AttentionRequest> = {}): Allocation {
  const r = req(id, requestPartial);
  ledger.append({ kind: 'request_received', at: r.receivedAt!, request: r });
  const a = baseAlloc(id, partial);
  const d = attachDistinction(r, frame, a);
  ledger.append({ kind: 'allocation', at: a.decidedAt, allocation: a });
  ledger.append({ kind: 'distinction', at: d.at, distinction: d });
  return a;
}

function bucketOf(ledger: Ledger, id: string, now = new Date(2026, 11, 16, 10, 0), f: Frame = frame): string {
  const s = surfacePayload(ledger, f, now);
  for (const g of s.groups) if (g.items.some((i: any) => i.id === id)) return g.id;
  return '(none)';
}

function allIds(ledger: Ledger, f: Frame = frame, now = new Date(2026, 11, 16, 10, 0)): string[] {
  const s = surfacePayload(ledger, f, now);
  return s.groups.flatMap((g: any) => g.items.map((i: any) => i.id));
}

test('surface-state: now needs an active deep/medium window; a glance-only window is not now', () => {
  const l = freshLedger();
  unit(l, 'now-a');
  assert.equal(bucketOf(l, 'now-a', new Date(2026, 11, 16, 10, 0)), 'focus');
  assert.equal(bucketOf(l, 'now-a', new Date(2026, 11, 16, 8, 0)), 'upcoming');
  const glanceOnly: Frame = { ...frame, windows: [{ id: 'g', start: '00:00', end: '23:59', depth: 'glance', days: ['all'] }] };
  assert.equal(bucketOf(l, 'now-a', new Date(2026, 11, 16, 10, 0), glanceOnly), 'upcoming');
});

test('surface-state: upcoming says when (next window / dated batch), never a fake time', () => {
  const l = freshLedger();
  unit(l, 'wait-now');
  unit(l, 'wait-batch', { form: 'batch', visibility: 'listed', windowId: 'deep', windowDate: '2026-12-18' });
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 8, 0));
  const up = s.groups.find((g: any) => g.id === 'upcoming')!.items;
  assert.equal(up.find((i: any) => i.id === 'wait-now').whenLabel, '今天 09:00–11:00 · deep');
  assert.equal(up.find((i: any) => i.id === 'wait-now').deliveryState.kind, 'scheduled');
  assert.equal(up.find((i: any) => i.id === 'wait-batch').whenLabel, 'deep 2026-12-18 09:00–11:00');
});

test('surface-state: future dated promise keeps its date when its Frame window was removed', () => {
  const l = freshLedger();
  unit(l, 'dated-now', { form: 'now', windowId: 'removed', windowDate: '2026-12-20' });
  unit(l, 'dated-defer', { form: 'defer', visibility: 'listed', windowId: 'removed', windowDate: '2026-12-20' });
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 8, 0));
  const up = s.groups.find((g: any) => g.id === 'upcoming')!.items;
  for (const id of ['dated-now', 'dated-defer']) {
    const item = up.find((i: any) => i.id === id);
    assert.ok(item, id + ' is scheduled');
    assert.equal(item.deliveryState.kind, 'scheduled');
    assert.equal(item.whenLabel, '2026-12-20', id + ' keeps the dated promise, never a fake next-window time');
  }
  const restoredFrame: Frame = { ...frame, windows: [...(frame.windows ?? []), { id: 'removed', start: '14:00', end: '15:00', depth: 'deep', days: ['all'] }] };
  const restored = surfacePayload(l, restoredFrame, new Date(2026, 11, 16, 8, 0));
  const up2 = restored.groups.find((g: any) => g.id === 'upcoming')!.items;
  for (const id of ['dated-now', 'dated-defer']) {
    assert.equal(up2.find((i: any) => i.id === id)?.whenLabel, 'removed 2026-12-20 14:00–15:00', id + ' names window and time when resolvable');
  }
});

test('surface-state: an empty user defer reason stays empty (never replaced by the allocation reason)', () => {
  const l = freshLedger();
  unit(l, 'blank-defer', { form: 'now', visibility: 'surfaced', reason: 'judge now' });
  l.append({ kind: 'defer', at: '2026-12-16T09:05:00.000Z', requestId: 'blank-defer', reason: '' });
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 10, 0));
  const item = s.groups.find((g: any) => g.id === 'deferredByUser')!.items.find((i: any) => i.id === 'blank-defer');
  assert.ok(item);
  assert.equal(item.deferReason, '');
  assert.equal(item.deferReasonLabel, undefined);
  assert.equal(item.deferReasonLabelEn, undefined);
  assert.equal(item.reason, 'judge now', 'allocation reason stays in its own field, not the user reason slot');
});

test('surface-state: dated Hozo deferral is scheduled / due / expired, not paused', () => {
  const l = freshLedger();
  unit(l, 'defer-future', { form: 'defer', visibility: 'listed', windowId: 'deep', windowDate: '2026-12-17' });
  unit(l, 'defer-today', { form: 'defer', visibility: 'listed', windowId: 'deep', windowDate: '2026-12-16' });
  unit(l, 'defer-past', { form: 'defer', visibility: 'listed', windowId: 'deep', windowDate: '2026-12-15' });
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 10, 0));
  const groups: Record<string, any[]> = {};
  for (const g of s.groups) groups[g.id] = g.items;
  assert.deepEqual(groups.upcoming.map((i: any) => i.id), ['defer-future']);
  assert.deepEqual(groups.focus.map((i: any) => i.id), ['defer-today']);
  assert.equal(groups.upcoming[0].whenLabel, 'deep 2026-12-17 09:00–11:00');
  assert.equal(groups.focus[0].deliveryState.kind, 'now');
  assert.deepEqual(groups.missed.map((i: any) => i.id), ['defer-past']);
  assert.equal(groups.missed[0].missedWindowLabel, 'deep 2026-12-15 09:00–11:00');
  assert.equal(groups.pausedByHozo.length, 0, 'a dated deferral must not remain in Hozo paused');
});


test('surface-state: form=now never promises a glance window (v14 11:30 / 13:35 / 13:50)', () => {
  const v14: Frame = { ...frame, windows: [
    { id: 'w1', start: '09:30', end: '11:00', depth: 'deep', days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
    { id: 'w2', start: '15:00', end: '16:30', depth: 'deep', days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
    { id: 'w3', start: '13:30', end: '13:45', depth: 'glance', days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
    { id: 'w4', start: '17:30', end: '17:45', depth: 'glance', days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
    { id: 'w5', start: '21:30', end: '21:45', depth: 'glance', days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
  ] };
  const l = freshLedger();
  unit(l, 'v14-now');
  for (const [h, m] of [[11, 30], [13, 35], [13, 50]]) {
    const at = new Date(2026, 11, 17, h, m);
    const s = surfacePayload(l, v14, at);
    const up = s.groups.find((g: any) => g.id === 'upcoming')!.items;
    const item = up.find((i: any) => i.id === 'v14-now');
    assert.ok(item, 'still upcoming at ' + h + ':' + m);
    assert.equal(item.deliveryState.kind, 'scheduled');
    assert.equal(item.whenLabel, '今天 15:00–16:30 · w2', 'must promise only the next non-glance window, not w3');
    assert.equal(item.whenLabel.includes('w3'), false);
  }
  // Positive control: when the non-glance w2 is active the same item is focus, not upcoming.
  const during = surfacePayload(l, v14, new Date(2026, 11, 17, 15, 5));
  assert.ok(during.groups.find((g: any) => g.id === 'focus')!.items.some((i: any) => i.id === 'v14-now'));
});

test('surface-state: pull-now on a user-deferred accept item is honored as focus, undo returns to deferredByUser', () => {
  const l = freshLedger();
  unit(l, 'pulled-deferred', { form: 'defer', visibility: 'listed' });
  l.append({ kind: 'defer', at: '2026-12-16T09:00:00.000Z', requestId: 'pulled-deferred', reason: 'later' });
  assert.equal(bucketOf(l, 'pulled-deferred'), 'deferredByUser');
  // /api/pull-now appends a human revision with pulledNow=true while terminal remains deferred.
  const r = req('pulled-deferred');
  const pulled = baseAlloc('pulled-deferred', { form: 'defer', visibility: 'listed', revision: 2, pulledNow: true, decidedAt: '2026-12-16T09:30:00.000Z' });
  const d = attachDistinction(r, frame, pulled);
  l.append({ kind: 'allocation', at: pulled.decidedAt, allocation: pulled });
  l.append({ kind: 'distinction', at: d.at, distinction: d });
  assert.equal(bucketOf(l, 'pulled-deferred'), 'focus', 'explicit pull-now must beat the previous deferred terminal');
  const restored = baseAlloc('pulled-deferred', { form: 'defer', visibility: 'listed', revision: 3, decidedAt: '2026-12-16T09:40:00.000Z' });
  const d2 = attachDistinction(r, frame, restored);
  l.append({ kind: 'allocation', at: restored.decidedAt, allocation: restored });
  l.append({ kind: 'distinction', at: d2.at, distinction: d2 });
  assert.equal(bucketOf(l, 'pulled-deferred'), 'deferredByUser', 'undo pull returns to user-deferred');
});

test('surface-state: Defer and Pull now precedence follows ledger order in both directions', () => {
  const at8 = new Date(2026, 11, 16, 8, 0);
  // Direction A: upcoming -> pull now -> focus -> later defer -> deferredByUser.
  const a = freshLedger();
  unit(a, 'pull-then-defer');
  assert.equal(bucketOf(a, 'pull-then-defer', at8), 'upcoming');
  const ar = req('pull-then-defer');
  const ap = baseAlloc('pull-then-defer', { revision: 2, pulledNow: true, decidedAt: '2026-12-16T07:30:00.000Z' });
  const ad = attachDistinction(ar, frame, ap);
  a.append({ kind: 'allocation', at: ap.decidedAt, allocation: ap });
  a.append({ kind: 'distinction', at: ad.at, distinction: ad });
  assert.equal(bucketOf(a, 'pull-then-defer', at8), 'focus');
  a.append({ kind: 'defer', at: '2026-12-16T07:40:00.000Z', requestId: 'pull-then-defer', reason: 'later' });
  assert.equal(bucketOf(a, 'pull-then-defer', at8), 'deferredByUser', 'a defer newer than pulledNow must win');
  const sc = surfacePayload(a, frame, at8);
  assert.equal(sc.counts.focus, 0);
  assert.equal(sc.counts.deferredByUser, 1);
  // Direction B: defer -> pull now -> focus (pulledNow allocation is newer than the last defer).
  const b = freshLedger();
  unit(b, 'defer-then-pull');
  b.append({ kind: 'defer', at: '2026-12-16T07:00:00.000Z', requestId: 'defer-then-pull', reason: 'later' });
  assert.equal(bucketOf(b, 'defer-then-pull', at8), 'deferredByUser');
  const br = req('defer-then-pull');
  const bp = baseAlloc('defer-then-pull', { revision: 2, pulledNow: true, decidedAt: '2026-12-16T07:30:00.000Z' });
  const bd = attachDistinction(br, frame, bp);
  b.append({ kind: 'allocation', at: bp.decidedAt, allocation: bp });
  b.append({ kind: 'distinction', at: bd.at, distinction: bd });
  assert.equal(bucketOf(b, 'defer-then-pull', at8), 'focus', 'pull-now newer than the last defer wins');
});

test('surface-state: missed uses time OR prior presentation evidence, never the delivery event as a group switch', () => {
  const l = freshLedger();
  unit(l, 'missed-dated', { windowId: 'deep', windowDate: '2020-01-01' });
  unit(l, 'seen-now');
  l.append({ kind: 'delivery', at: '2026-12-16T09:05:00.000Z', requestId: 'seen-now', form: 'now', windowArrival: true });
  unit(l, 'seen-surface');
  l.append({ kind: 'surfaced', at: '2026-12-16T09:05:00.000Z', requestId: 'seen-surface' });
  unit(l, 'unseen-now');
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 12, 0));
  const groups: Record<string, any> = {};
  for (const g of s.groups) groups[g.id] = g.items;
  assert.equal(groups.missed.find((i: any) => i.id === 'missed-dated').wasShown, false);
  assert.equal(groups.missed.find((i: any) => i.id === 'seen-now').wasShown, true);
  assert.equal(groups.missed.find((i: any) => i.id === 'seen-surface').wasShown, true);
  assert.equal(groups.upcoming.some((i: any) => i.id === 'unseen-now'), true, 'never shown + windowless now stays upcoming');
  // During the active window both are still due, i.e. focus, not missed.
  const during = surfacePayload(l, frame, new Date(2026, 11, 16, 10, 0));
  const focusDuring = during.groups.find((g: any) => g.id === 'focus')!.items.map((i: any) => i.id);
  assert.ok(focusDuring.includes('seen-now'));
  assert.ok(focusDuring.includes('seen-surface'));
  assert.ok(focusDuring.includes('unseen-now'));
});

test('surface-state: batch is glance when due; windowless batch falls into glance; missed stays missed', () => {
  const l = freshLedger();
  unit(l, 'batch-active', { form: 'batch', windowId: 'deep' });
  unit(l, 'batch-no-window', { form: 'batch', windowId: undefined });
  unit(l, 'batch-missed', { form: 'batch', windowId: 'deep', windowDate: '2020-01-01' });
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 10, 0));
  const groups: Record<string, any> = {};
  for (const g of s.groups) groups[g.id] = g.items;
  assert.deepEqual(groups.glance.map((i: any) => i.id).sort(), ['batch-active', 'batch-no-window']);
  assert.ok(groups.missed.some((i: any) => i.id === 'batch-missed'));
  assert.equal(groups.focus.some((i: any) => i.id === 'batch-active'), false);
});

test('surface-state: urgent bypasses quiet; form=defer without user defer is pausedByHozo; a defer event is deferredByUser; resurface returns to focus', () => {
  const quietFrame: Frame = { ...frame, quiet: [{ start: '00:00', end: '23:59', days: ['all'] }] };
  const l = freshLedger();
  unit(l, 'urgent-1', { urgent: true });
  unit(l, 'auto-defer', { form: 'defer', visibility: 'listed', windowId: 'deep' });
  unit(l, 'user-defer', { form: 'defer', visibility: 'listed' });
  l.append({ kind: 'defer', at: '2026-12-16T09:00:00.000Z', requestId: 'user-defer', reason: 'later', until: '2026-12-17T09:00:00.000Z' });
  const s = surfacePayload(l, quietFrame, new Date(2026, 11, 16, 10, 0));
  const groups: Record<string, any> = {};
  for (const g of s.groups) groups[g.id] = g.items;
  assert.equal(groups.focus.some((i: any) => i.id === 'urgent-1'), true, 'urgent overrides quiet');
  assert.equal(groups.pausedByHozo.some((i: any) => i.id === 'auto-defer'), true);
  assert.equal(groups.pausedByHozo.find((i: any) => i.id === 'auto-defer').whenLabel, undefined, 'form=defer has no window promise even if windowId exists');
  assert.equal(groups.deferredByUser.some((i: any) => i.id === 'user-defer'), true);
  assert.equal(groups.deferredByUser[0].deferReason, 'later');
  l.append({ kind: 'resurface', at: '2026-12-16T10:01:00.000Z', requestId: 'user-defer' });
  const s2 = surfacePayload(l, quietFrame, new Date(2026, 11, 16, 10, 2));
  assert.ok(s2.groups.find((g: any) => g.id === 'focus')!.items.some((i: any) => i.id === 'user-defer'));
  assert.equal(s2.groups.find((g: any) => g.id === 'deferredByUser')!.items.length, 0);
});

test('surface-state: user defer returns at a valid due until; missing/invalid until and Hozo-paused items stay put', () => {
  const l = freshLedger();
  const now = new Date(2026, 11, 16, 10, 0);
  const past = new Date(2026, 11, 16, 9, 0).toISOString();
  const future = new Date(2026, 11, 16, 11, 0).toISOString();
  for (const id of ['defer-past', 'defer-future', 'defer-none', 'defer-invalid', 'defer-redefer', 'paused-old']) {
    unit(l, id, id === 'paused-old' ? { form: 'defer' } : {});
  }
  l.append({ kind: 'defer', at: '2026-12-16T01:00:00.000Z', requestId: 'defer-past', reason: 'later', until: past });
  l.append({ kind: 'defer', at: '2026-12-16T01:00:00.000Z', requestId: 'defer-future', reason: 'later', until: future });
  l.append({ kind: 'defer', at: '2026-12-16T01:00:00.000Z', requestId: 'defer-none', reason: 'later' });
  l.append({ kind: 'defer', at: '2026-12-16T01:00:00.000Z', requestId: 'defer-invalid', reason: 'later', until: '09:30' });
  l.append({ kind: 'defer', at: '2026-12-16T01:00:00.000Z', requestId: 'defer-redefer', reason: 'later', until: past });
  l.append({ kind: 'defer', at: '2026-12-16T01:30:00.000Z', requestId: 'defer-redefer', reason: 'later', until: future });
  const s = surfacePayload(l, frame, now);
  const groups: Record<string, any[]> = {};
  for (const g of s.groups) groups[g.id] = g.items;
  assert.deepEqual(groups.focus.map((i: any) => i.id), ['defer-past'], 'a valid due until returns the item as resurfaced/due');
  assert.deepEqual(groups.deferredByUser.map((i: any) => i.id).sort(), ['defer-future', 'defer-invalid', 'defer-none', 'defer-redefer']);
  assert.deepEqual(groups.pausedByHozo.map((i: any) => i.id), ['paused-old'], 'form=defer without a user defer never auto-returns by time');
  assert.equal(s.counts.open, 6);
});

test('surface-state: deferred rows sort by displayed defer age, not allocation age', () => {
  const l = freshLedger();
  const now = new Date('2026-12-16T12:00:00.000Z');
  unit(l, 'old-alloc-fresh-defer', { decidedAt: '2026-12-10T00:00:00.000Z' });
  unit(l, 'new-alloc-old-defer', { decidedAt: '2026-12-13T00:00:00.000Z' });
  l.append({ kind: 'defer', at: '2026-12-16T08:00:00.000Z', requestId: 'old-alloc-fresh-defer', reason: 'later' });
  l.append({ kind: 'defer', at: '2026-12-14T00:00:00.000Z', requestId: 'new-alloc-old-defer', reason: 'later' });
  const s = surfacePayload(l, frame, now);
  const deferred = s.groups.find((g: any) => g.id === 'deferredByUser')!.items;
  assert.deepEqual(deferred.map((i: any) => i.id), ['new-alloc-old-defer', 'old-alloc-fresh-defer'], 'older defer (60h) sorts before a fresh defer (4h) even when allocation age is reversed');
  assert.equal(deferred[0].deferAgeHours, 60);
  assert.equal(deferred[1].deferAgeHours, 4);
  assert.equal(deferred[0].ageHours, 84);
  assert.equal(deferred[1].ageHours, 156);
});

test('surface-state: paused debt review threshold is strict >72h', () => {
  const l = freshLedger();
  const now = new Date('2026-12-16T12:00:00.000Z');
  const exact = new Date(now.getTime() - 72 * 3_600_000).toISOString();
  const over = new Date(now.getTime() - 72 * 3_600_000 - 1).toISOString();
  unit(l, 'paused-exact', { form: 'defer', decidedAt: exact });
  unit(l, 'paused-over', { form: 'defer', decidedAt: over });
  const s = surfacePayload(l, frame, now);
  const paused = s.groups.find((g: any) => g.id === 'pausedByHozo')!.items;
  const exactItem = paused.find((i: any) => i.id === 'paused-exact');
  const overItem = paused.find((i: any) => i.id === 'paused-over');
  assert.equal(exactItem.ageHours, 72);
  assert.equal(exactItem.debtReviewOver, false, 'exactly 72h is not past the strict threshold');
  assert.ok(overItem.ageHours > 72);
  assert.equal(overItem.debtReviewOver, true, '72h + 1ms is past the threshold');
});

test('surface-state: visibility=listed on accept is not digest; only non-accept listed is digest', () => {
  const l = freshLedger();
  unit(l, 'accept-listed', { form: 'batch', visibility: 'listed', windowId: 'deep', windowDate: '2026-12-18' });
  unit(l, 'absorb-listed', { form: 'batch', disposition: 'absorb', visibility: 'listed', reason: 'matches outOfScope', autonomy: { level: 2, capability: 'self_heal', allowed: true } });
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 8, 0));
  const groups: Record<string, any> = {};
  for (const g of s.groups) groups[g.id] = g.items;
  assert.equal(groups.upcoming.some((i: any) => i.id === 'accept-listed'), true);
  assert.equal(groups.digest.some((i: any) => i.id === 'accept-listed'), false);
  assert.deepEqual(groups.digest.map((i: any) => i.id), ['absorb-listed']);
  assert.equal(groups.digest[0].outOfScope, true);
});

test('surface-state: accepted machine errors are technical audit, not human obligations; user defer and Pull now keep their ownership', () => {
  const l = freshLedger();
  unit(l, 'err-now', {}, { kind: 'error', class: 'signal', priority: 2 });
  unit(l, 'err-missed', { windowDate: '2020-01-01' }, { kind: 'error', class: 'signal', priority: 2 });
  unit(l, 'err-deferred', { form: 'defer' }, { kind: 'error', class: 'signal', priority: 2 });
  l.append({ kind: 'defer', at: '2026-12-16T09:00:00.000Z', requestId: 'err-deferred', reason: 'later' });
  unit(l, 'err-pulled', { windowDate: '2020-01-01', pulledNow: true }, { kind: 'error', class: 'signal', priority: 2 });
  unit(l, 'err-resurfaced', { form: 'defer' }, { kind: 'error', class: 'signal', priority: 2 });
  l.append({ kind: 'defer', at: '2026-12-16T09:05:00.000Z', requestId: 'err-resurfaced', reason: 'later' });
  l.append({ kind: 'resurface', at: '2026-12-16T09:30:00.000Z', requestId: 'err-resurfaced' });
  unit(l, 'normal-status', {}, { kind: 'status', class: 'outcome', priority: 1 });
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 10, 0));
  const groups: Record<string, any[]> = {};
  for (const g of s.groups) groups[g.id] = g.items;
  assert.deepEqual(groups.technical.map((i: any) => i.id).sort(), ['err-missed', 'err-now']);
  assert.equal(groups.missed.some((i: any) => i.id === 'err-missed'), false, 'machine error is no longer in missed');
  assert.equal(groups.missed.length, 0, 'no machine error remains in Window missed');
  assert.deepEqual(groups.focus.map((i: any) => i.id).sort(), ['err-pulled', 'err-resurfaced', 'normal-status'], 'user Pull now or Resurface claims the item into focus; non-error status requests follow the normal allocation');
  assert.deepEqual(groups.deferredByUser.map((i: any) => i.id), ['err-deferred'], 'a user Defer remains user-owned');
  assert.equal(groups.technical.find((i: any) => i.id === 'err-now').request.kind, 'error');
  assert.equal(s.counts.technical, 2);
  assert.equal(s.counts.open, 4, 'technical items are not open human obligations');
  assert.equal(s.counts.noAction, 2, 'technical items count as no-action records');
  assert.equal(s.counts.totalRequests, 6);
});

test('surface-state: handled separates result and authority; legacy and user closures stay closed', () => {
  const l = freshLedger();
  unit(l, 'decided', { form: 'defer', disposition: 'absorb', visibility: 'absorbed', reason: 'outcome absorbed', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } });
  unit(l, 'returned', { form: 'defer', disposition: 'return', visibility: 'absorbed', reason: 'escape: status', autonomy: { level: 2, capability: 'reject_pseudo', allowed: true } });
  unit(l, 'refused', { form: 'defer', disposition: 'reject', visibility: 'absorbed', reason: 'matches never (human boundary)' });
  unit(l, 'legacy', { form: 'defer', disposition: 'absorb', visibility: 'absorbed', reason: 'legacy absorb' });
  unit(l, 'acted-by-hozo', { form: 'now', visibility: 'surfaced' });
  const res: ResolutionRecord = { id: 'res-1', requestId: 'acted-by-hozo', verb: 'allow_once', by: 'a_attn', capability: 'dsh.approval', status: 'succeeded', attempt: 1, idempotencyKey: 'k1', at: '2026-12-16T09:30:00.000Z', settledAt: '2026-12-16T09:30:01.000Z', receipt: { at: '2026-12-16T09:30:01.000Z', source: 'dsh', outcome: 'allowed-once' }, authorization: { level: 3, capability: 'dsh.approval', allowed: true } };
  l.append({ kind: 'resolution', at: res.at, resolution: res });
  unit(l, 'acted-unconfirmed', { form: 'now', visibility: 'surfaced' });
  const unconfirmedRes: ResolutionRecord = { ...res, id: 'res-unconfirmed', requestId: 'acted-unconfirmed', receipt: undefined };
  l.append({ kind: 'resolution', at: '2026-12-16T09:30:30.000Z', resolution: unconfirmedRes });
  unit(l, 'user-handled', { form: 'now', visibility: 'surfaced' });
  const ures: ResolutionRecord = { ...res, id: 'res-2', requestId: 'user-handled', by: 'user', authorization: undefined, receipt: { ...res.receipt!, outcome: 'denied' } };
  l.append({ kind: 'resolution', at: '2026-12-16T09:31:00.000Z', resolution: ures });
  unit(l, 'timeout-absorb', { form: 'batch', disposition: 'absorb', visibility: 'absorbed', reason: 'outcome absorbed', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } });
  const timeoutRes: ResolutionRecord = { ...res, id: 'res-timeout', requestId: 'timeout-absorb', status: 'timeout', error: 'source acknowledgement timeout', errorCode: 'source acknowledgement timeout' };
  l.append({ kind: 'resolution', at: '2026-12-16T09:34:00.000Z', resolution: timeoutRes });
  unit(l, 'submitted-absorb', { form: 'batch', disposition: 'absorb', visibility: 'absorbed', reason: 'outcome absorbed', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } });
  const submittedRes: ResolutionRecord = { ...res, id: 'res-submitted', requestId: 'submitted-absorb', status: 'submitted', settledAt: undefined };
  l.append({ kind: 'resolution', at: '2026-12-16T09:35:00.000Z', resolution: submittedRes });
  unit(l, 'ignored', { form: 'now', visibility: 'surfaced' });
  l.append({ kind: 'ignore', at: '2026-12-16T09:32:00.000Z', requestId: 'ignored' });
  unit(l, 'failed-action', { form: 'now', visibility: 'surfaced' });
  const fres: ResolutionRecord = { ...res, id: 'res-3', requestId: 'failed-action', status: 'failed', receipt: undefined };
  l.append({ kind: 'resolution', at: '2026-12-16T09:33:00.000Z', resolution: fres });

  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 10, 0));
  const groups: Record<string, any[]> = {};
  for (const g of s.groups) groups[g.id] = g.items;
  const handled = groups.handled;
  assert.equal(handled.find((i: any) => i.id === 'decided').resultLabel, '本地记录（历史）', 'legacy low-risk local record is not a source action');
  assert.equal(handled.find((i: any) => i.id === 'decided').hozoHandle, '本地代决');
  assert.equal(handled.find((i: any) => i.id === 'decided').authorityLabel, '已授权自决（low_risk_decide）');
  assert.equal(handled.find((i: any) => i.id === 'decided').authorityLabelEn, 'Authorized by autonomy (low_risk_decide)');
  assert.equal(handled.find((i: any) => i.id === 'returned').resultLabel, '已打回');
  assert.equal(handled.find((i: any) => i.id === 'refused').resultLabel, '已拒绝');
  assert.equal(handled.find((i: any) => i.id === 'acted-by-hozo').resultLabel, '已代行');
  assert.equal(handled.find((i: any) => i.id === 'acted-by-hozo').lastResolution.receipt.outcome, 'allowed-once');
  assert.equal(handled.find((i: any) => i.id === 'acted-by-hozo').authorityLabel, '已授权代行（dsh.approval）');
  assert.equal(handled.find((i: any) => i.id === 'acted-by-hozo').authorityLabelEn, 'Authorized action (dsh.approval)');
  assert.equal(handled.find((i: any) => i.id === 'acted-by-hozo').receiptConfirmed, true);
  const unconfirmed = handled.find((i: any) => i.id === 'acted-unconfirmed');
  assert.equal(unconfirmed.resultLabel, '已提交', 'authorized action without source receipt must not claim acted');
  assert.equal(unconfirmed.hozoHandle, '来源未确认');
  assert.equal(unconfirmed.receiptConfirmed, false);
  assert.equal(unconfirmed.receiptUnconfirmed, true);
  const timeoutItem = handled.find((i: any) => i.id === 'timeout-absorb');
  assert.equal(timeoutItem.resultLabel, '本地记录（历史）');
  assert.equal(timeoutItem.receiptConfirmed, false, 'a timeout resolution with receipt.outcome is not a source receipt');
  assert.equal(timeoutItem.receiptUnconfirmed, true);
  assert.equal(timeoutItem.authorityLabel, '已授权自决（low_risk_decide）');
  const submittedItem = handled.find((i: any) => i.id === 'submitted-absorb');
  assert.equal(submittedItem.receiptConfirmed, false, 'a submitted resolution is not yet a source receipt');
  assert.equal(submittedItem.receiptUnconfirmed, true);
  assert.equal(handled.some((i: any) => i.id === 'legacy'), false, 'legacy absorption without authority is not handled');
  assert.equal(groups.closed.find((i: any) => i.id === 'legacy').closedKind, 'legacy-absorbed');
  assert.equal(groups.closed.find((i: any) => i.id === 'user-handled').closedKind, 'resolved');
  assert.equal(groups.closed.find((i: any) => i.id === 'ignored').closedKind, 'ignored');
  assert.equal(groups.focus.some((i: any) => i.id === 'failed-action'), true, 'failed action stays in its active bucket');
  assert.equal(handled.some((i: any) => i.id === 'failed-action'), false);
});

test('surface-state: active no-attention requires self_heal/low_risk_decide authority', () => {
  const l = freshLedger();
  unit(l, 'active-self-heal', { disposition: 'accept', visibility: 'absorbed', form: 'batch', release: 'self_heal', reason: 'matches outOfScope', autonomy: { level: 2, capability: 'self_heal', allowed: true } });
  unit(l, 'active-outcome', { disposition: 'accept', visibility: 'absorbed', form: 'defer', release: 'n/a', reason: 'low-risk outcome: local record', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } });
  unit(l, 'bad-capability', { disposition: 'accept', visibility: 'absorbed', form: 'batch', release: 'wait', reason: 'malformed', autonomy: { level: 2, capability: 'prepare_context', allowed: true } });
  unit(l, 'bad-authority', { disposition: 'accept', visibility: 'absorbed', form: 'batch', release: 'self_heal', reason: 'malformed', autonomy: { level: 2, capability: 'self_heal', allowed: false } });
  unit(l, 'legacy-digest', { disposition: 'absorb', visibility: 'listed', form: 'batch', reason: 'matches outOfScope', autonomy: { level: 2, capability: 'self_heal', allowed: true } });
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 10, 0));
  const groups: Record<string, any[]> = {};
  for (const g of s.groups) groups[g.id] = g.items;
  assert.deepEqual(groups.digest.map((i: any) => i.id).sort(), ['active-outcome', 'active-self-heal', 'legacy-digest']);
  assert.equal(groups.needsRepair.find((i: any) => i.id === 'bad-capability').repairReason, 'no-attention-without-authority');
  assert.equal(groups.needsRepair.find((i: any) => i.id === 'bad-authority').repairReason, 'no-attention-without-authority');
  assert.equal(groups.handled.some((i: any) => i.id === 'active-outcome'), false, 'new outcome no-attention is never handled');
});


test('surface-state: an a_attn succeeded resolution without authorization does not close or count as handled', () => {
  const l = freshLedger();
  unit(l, 'unauth-aattn');
  const res: any = { id: 'res-unauth', requestId: 'unauth-aattn', verb: 'allow_once', by: 'a_attn', capability: 'dsh.approval', status: 'succeeded', attempt: 1, idempotencyKey: 'ku', at: '2026-12-16T09:30:00.000Z', receipt: { at: '2026-12-16T09:30:01.000Z', source: 'dsh', outcome: 'allowed-once' }, authorization: { level: 3, capability: 'dsh.approval', allowed: false } };
  l.append({ kind: 'resolution', at: res.at, resolution: res });
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 10, 0));
  const bucket = s.groups.find((g: any) => g.items.some((i: any) => i.id === 'unauth-aattn'))?.id;
  assert.equal(bucket, 'focus', 'invalid a_attn success stays in its original accept bucket');
  assert.equal(s.groups.find((g: any) => g.id === 'handled')!.items.length, 0);
  assert.equal(s.groups.find((g: any) => g.id === 'closed')!.items.length, 0);
  assert.equal(s.groups.find((g: any) => g.id === 'focus')!.items[0].lastResolution.status, 'succeeded', 'the receipt/record is still visible for audit');
  // A later failed resolution must not revive the invalid success as a terminal 'resolved'.
  const failed: any = { ...res, id: 'res-unauth-failed', status: 'failed', authorization: undefined, at: '2026-12-16T09:35:00.000Z' };
  l.append({ kind: 'resolution', at: failed.at, resolution: failed });
  const s2 = surfacePayload(l, frame, new Date(2026, 11, 16, 10, 0));
  assert.equal(s2.groups.find((g: any) => g.id === 'focus')!.items.some((i: any) => i.id === 'unauth-aattn'), true, 'history filter is independent of the latest resolution');
  assert.equal(s2.groups.find((g: any) => g.id === 'closed')!.items.length, 0);
});

test('surface-state: incomplete records are needsRepair, never silently dropped or guessed into upcoming', () => {
  const l = freshLedger();
  // request with no allocation
  const only = req('only-request'); l.append({ kind: 'request_received', at: only.receivedAt!, request: only });
  // allocation with no distinction
  const noCutReq = req('no-cut'); l.append({ kind: 'request_received', at: noCutReq.receivedAt!, request: noCutReq });
  l.append({ kind: 'allocation', at: 't', allocation: baseAlloc('no-cut') });
  // invalid enum
  unit(l, 'bad-enum', { disposition: 'mystery' as any });
  // invalid window date
  unit(l, 'bad-date', { form: 'batch', windowId: 'deep', windowDate: '2026-13-99' });
  // non-accept but surfaced
  unit(l, 'bad-surface', { disposition: 'absorb', visibility: 'surfaced', autonomy: { level: 2, capability: 'self_heal', allowed: true } });
  // allocation with no request
  l.append({ kind: 'allocation', at: 't', allocation: baseAlloc('ghost') });
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 8, 0));
  const repair = s.groups.find((g: any) => g.id === 'needsRepair')!.items;
  const byId = new Map(repair.map((i: any) => [i.id, i]));
  assert.equal(byId.get('only-request').repairReason, 'missing-allocation');
  assert.equal(byId.get('no-cut').repairReason, 'invalid-cut');
  assert.equal(byId.get('bad-enum').repairReason, 'invalid-allocation');
  assert.equal(byId.get('bad-date').repairReason, 'invalid-window-date');
  assert.equal(byId.get('bad-surface').repairReason, 'non-accept-surfaced');
  assert.equal(byId.get('ghost').repairReason, 'missing-request');
  assert.equal(surfacePayload(l, frame, new Date(2026, 11, 16, 8, 0)).groups.find((g: any) => g.id === 'upcoming')!.items.length, 0, 'repair items are not leaked to upcoming');
  const c = s.counts;
  assert.equal(c.needsRepair, 6);
  assert.equal(c.totalRequests, 6);
});

test('surface-state: merge aliases are covered without duplicate cards; every request has one home', () => {
  const l = freshLedger();
  const a = req('merge-a'); const b = req('merge-b');
  l.append({ kind: 'request_received', at: a.receivedAt!, request: a });
  l.append({ kind: 'request_received', at: b.receivedAt!, request: b });
  const alloc = baseAlloc('merge-a', { requestIds: ['merge-a', 'merge-b'], mergedFrom: ['merge-b'], form: 'batch', visibility: 'listed', windowId: 'deep', windowDate: '2026-12-18' });
  const d = attachDistinction(a, frame, alloc);
  l.append({ kind: 'allocation', at: alloc.decidedAt, allocation: alloc });
  l.append({ kind: 'distinction', at: d.at, distinction: d });
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 8, 0));
  const ids = s.groups.flatMap((g: any) => g.items.map((i: any) => i.id));
  assert.deepEqual(ids, ['merge-a']);
  assert.equal(s.groups.find((g: any) => g.id === 'needsRepair')!.items.length, 0);
  assert.equal(s.counts.totalRequests, 1);
  assert.equal(allIds(l).length, new Set(allIds(l)).size);
});

test('surface-state: partition, counts and pure-read invariants', () => {
  const l = freshLedger();
  unit(l, 'p-focus');
  unit(l, 'p-glance', { form: 'batch', windowId: 'deep' });
  unit(l, 'p-upcoming', { form: 'batch', windowId: 'deep', windowDate: '2026-12-18' });
  unit(l, 'p-missed', { windowId: 'deep', windowDate: '2020-01-01' });
  unit(l, 'p-paused', { form: 'defer' });
  unit(l, 'p-user-defer', { form: 'defer' });
  l.append({ kind: 'defer', at: '2026-12-16T09:00:00.000Z', requestId: 'p-user-defer', reason: 'later' });
  unit(l, 'p-digest', { disposition: 'absorb', visibility: 'listed', form: 'batch' });
  unit(l, 'p-handled', { disposition: 'absorb', visibility: 'absorbed', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } });
  unit(l, 'p-closed', { form: 'now' });
  l.append({ kind: 'ignore', at: '2026-12-16T09:10:00.000Z', requestId: 'p-closed' });
  const before = l.all().length;
  const s = surfacePayload(l, frame, new Date(2026, 11, 16, 10, 0));
  assert.equal(l.all().length, before, 'surfacePayload is a pure read');
  const ids = s.groups.flatMap((g: any) => g.items.map((i: any) => i.id));
  assert.equal(ids.length, new Set(ids).size, 'no request appears in two groups');
  for (const g of s.groups) assert.equal(s.counts[g.id], g.items.length, 'count matches group length for ' + g.id);
  const c = s.counts;
  assert.equal(c.dueNow, c.focus + c.glance);
  assert.equal(c.open, c.focus + c.glance + c.upcoming + c.missed + c.pausedByHozo + c.deferredByUser);
  assert.equal(c.noAction, c.digest + c.technical + c.needsRepair + c.handled + c.closed);
  assert.equal(c.totalRequests, ids.length);
  assert.equal(c.totalRequests, 9);
  assert.deepEqual(surfaceCounts(s.groups), c);
  assert.equal(isLocalYmd(localYmd(new Date(2026, 11, 16, 10, 0))), true);
  assert.equal(isLocalYmd('2026-02-30'), false);
  assert.equal(isLocalYmd('2026-13-01'), false);
  assert.equal(isLocalYmd('not-a-date'), false);
});
