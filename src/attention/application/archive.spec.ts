import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFrame } from './bootstrap.js';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { attachDistinction } from '../core/distinction.js';
import { surfacePayload } from '../transport/ui-read-model.js';
import { heldState } from './held.js';
import { ingestRequest } from './ingest.js';
import { findDuplicate } from './merge.js';
import { planHeldArchive, confirmHeldArchive, previewArchive, confirmArchive, planLegacyLocalArchive, confirmLegacyLocalArchive } from './archive.js';
import { traceRequest } from '../core/trace.js';
import { buildObservabilityPayload } from './observability.js';
import { ATTN_UNAVAILABLE_REASON } from '../core/model-readiness.js';
import { archivedRequestIds, usableSessionKey } from '../core/archive.js';
import { summarize } from '../core/metrics.js';
import { buildReport } from '../core/report.js';
import { proposeL2, confirmL2 } from './l2.js';
import { releaseHeldRequests } from './held-runtime.js';
import { dueSentinels } from './sentinels.js';
import { computeSpend } from '../core/budget.js';
import { spawnSync } from 'node:child_process';
import type { Allocation, AttentionRequest, Frame, LedgerEvent } from '../core/types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [],
  windows: [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], priorityRules: [], raw: {},
};
const now = new Date(2026, 11, 16, 10, 0);

function freshLedger(): Ledger { return new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-archive-')), 'l.jsonl')); }
function req(id: string, partial: Partial<AttentionRequest> = {}): AttentionRequest {
  return { id, source: 'dsh', summary: id, class: 'decide', priority: 2, receivedAt: '2026-12-16T00:00:00.000Z', ...partial };
}
function baseAlloc(id: string, partial: Partial<Allocation> = {}): Allocation {
  return { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'judge now', revision: 1, decidedAt: '2026-12-16T00:00:00.000Z', ...partial };
}
function unit(ledger: Ledger, id: string, reqPartial: Partial<AttentionRequest> = {}, allocPartial: Partial<Allocation> = {}): Allocation {
  const r = req(id, reqPartial);
  ledger.append({ kind: 'request_received', at: r.receivedAt!, request: r });
  const a = baseAlloc(id, allocPartial);
  const d = attachDistinction(r, frame, a);
  ledger.append({ kind: 'allocation', at: a.decidedAt, allocation: a });
  ledger.append({ kind: 'distinction', at: d.at, distinction: d });
  return a;
}
function held(ledger: Ledger, id: string, reqPartial: Partial<AttentionRequest> = {}) {
  const r = req(id, reqPartial);
  ledger.append({ kind: 'request_received', at: r.receivedAt!, request: r });
  ledger.append({ kind: 'held', at: '2026-12-16T00:00:01.000Z', requestId: id, reason: 'model_unavailable' });
}
function approvalReq(id: string, sessionId: string, partial: Partial<AttentionRequest> = {}): AttentionRequest {
  return req('dsh:approval:' + id, { summary: 'DSH 请求批准：bash', kind: 'decision', provenance: 'agent_request', noMerge: true, sourceRef: { approvalRequestId: id, sessionId }, ...partial });
}
function visibleIds(ledger: Ledger): string[] {
  return surfacePayload(ledger, frame, now).groups.flatMap((g: any) => g.items.map((i: any) => i.id));
}
function coverage(events: LedgerEvent[]) {
  const times = events.map(e => e.at).sort();
  return {
    ledger: { lines: times.length, parsed: times.length, badLines: 0, firstAt: times[0] ?? null, lastAt: times[times.length - 1] ?? null },
    spans: { lines: 0, parsed: 0, badLines: 0, firstAt: null, lastAt: null },
    usage: { lines: 0, parsed: 0, badLines: 0, firstTs: null, lastTs: null },
    traces: { count: 0 }, firstRecordAt: null, lastRecordAt: null,
  };
}

test('archive: usable session archives every related record; request-level only without a usable session', async () => {
  const ledger = freshLedger();
  unit(ledger, 's1-focus', { source: 'dsh', sourceRef: { sessionId: 's1' } });
  unit(ledger, 's1-closed', { source: 'dsh', sourceRef: { sessionId: 's1' } });
  ledger.append({ kind: 'ignore', at: '2026-12-16T00:01:00.000Z', requestId: 's1-closed' });
  held(ledger, 's1-held', { source: 'dsh', sourceRef: { sessionId: 's1' } });
  unit(ledger, 's2-other', { source: 'dsh', sourceRef: { sessionId: 's2' } });
  unit(ledger, 'no-session', { source: 'dsh' });
  unit(ledger, 'unknown-session', { source: 'dsh', sourceRef: { sessionId: 'unknown' } });

  const p = previewArchive({ ledger, requestId: 's1-focus' });
  assert.ok(p.ok && !p.alreadyArchived);
  assert.equal(p.scope, 'source_session');
  assert.equal(p.source, 'dsh');
  assert.equal(p.sessionId, 's1');
  assert.deepEqual(p.requestIds, ['s1-closed', 's1-focus', 's1-held']);
  assert.equal(p.count, 3);
  assert.deepEqual(p.blockers, []);
  assert.equal(summarize(ledger.all()).pending, 4, 'pending before archive excludes held and ignored requests');
  const reportBefore = buildReport(ledger.all(), frame, 7, now);
  assert.equal(reportBefore.received, 6);
  assert.equal(reportBefore.pending, 4);
  const before = ledger.all().length;
  const stale = confirmArchive({ ledger, requestId: 's1-focus', selectionHash: 'stale' });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, 'archive_selection_changed');
  assert.equal(ledger.all().length, before, 'stale hash appends nothing');
  const done = confirmArchive({ ledger, requestId: 's1-focus', selectionHash: p.selectionHash, now: new Date('2026-12-16T01:00:00.000Z') });
  assert.equal(done.ok, true);
  if (done.ok) { assert.equal(done.count, 3); assert.equal(done.scope, 'source_session'); }
  const ev = ledger.all().at(-1) as any;
  assert.equal(ev.kind, 'archive');
  assert.equal(ev.scope, 'source_session');
  assert.equal(ev.actor, 'user');
  assert.equal(ev.reason, 'manual_archive');
  assert.equal(ev.source, 'dsh');
  assert.equal(ev.sessionId, 's1');
  assert.deepEqual(ev.requestIds, ['s1-closed', 's1-focus', 's1-held']);
  const ids = visibleIds(ledger);
  for (const id of ['s1-focus', 's1-closed', 's1-held']) assert.equal(ids.includes(id), false, id + ' left the surface');
  assert.ok(ids.includes('s2-other'));
  assert.ok(ids.includes('no-session'));
  const counts = surfacePayload(ledger, frame, now).counts;
  assert.equal(counts.totalRequests, 3, 'archived session and held item are absent from visible counts');
  assert.equal(summarize(ledger.all()).pending, 3, 'archived session leaves summarize pending counts');
  const reportAfter = buildReport(ledger.all(), frame, 7, now);
  assert.equal(reportAfter.received, 3, 'archived requests leave report received counts');
  assert.equal(reportAfter.pending, 3);
  assert.equal(reportAfter.delivered, 0);
  assert.equal(reportAfter.absorbed, 0);
  assert.equal(heldState(ledger.all()).newHeld, 0, 'archived held request leaves held counts');
  const again = previewArchive({ ledger, requestId: 's1-focus' });
  assert.ok(again.ok);
  assert.equal(again.alreadyArchived, true);
  const len = ledger.all().length;
  const repeat = confirmArchive({ ledger, requestId: 's1-focus', selectionHash: p.selectionHash });
  assert.equal(repeat.ok, true);
  if (repeat.ok) assert.equal(repeat.idempotent, true);
  assert.equal(ledger.all().length, len, 'repeat archive is an idempotent no-op');
  const redelivery = await ingestRequest(req('s1-focus', { source: 'dsh', sourceRef: { sessionId: 's1' } }), frame, ledger, { modelReady: true });
  assert.equal(redelivery.kind, 'archived');
  assert.equal(ledger.all().length, len, 'redelivery writes nothing and does not resurrect an allocation');
  const tr = traceRequest(ledger.all(), 's1-focus');
  assert.ok(tr.some(l => l.kind === 'archive' && l.text.includes('archived scope=source_session') && l.text.includes('reason=manual_archive')));
  const obs = buildObservabilityPayload({ events: ledger.all(), spans: [], usage: [], coverage: coverage(ledger.all()), range: 'all', now });
  const row: any = obs.requests.items.find((r: any) => r.id === 's1-focus');
  assert.ok(row && row.archived);
  assert.equal(row.archived.scope, 'source_session');
  assert.equal(row.archived.reason, 'manual_archive');
  assert.equal(row.archived.actor, 'user');
});

test('archive: placeholder session ids never group; no-session request archives alone', () => {
  for (const sid of [undefined, '', '   ', 'unknown', 'UNKNOWN', '<unknown>', 'null', 'undefined', 'n/a', '-', '?']) {
    const key = usableSessionKey(req('x', { sourceRef: sid === undefined ? {} : { sessionId: sid } }));
    assert.equal(key, undefined, 'placeholder rejected: ' + JSON.stringify(sid));
  }
  const ledger = freshLedger();
  unit(ledger, 'u-empty', { source: 'dsh', sourceRef: {} });
  unit(ledger, 'u-unknown', { source: 'dsh', sourceRef: { sessionId: 'unknown' } });
  unit(ledger, 'u-blank', { source: 'dsh', sourceRef: { sessionId: '   ' } });
  unit(ledger, 'u-real', { source: 'dsh', sourceRef: { sessionId: 'real-session' } });
  for (const id of ['u-empty', 'u-unknown', 'u-blank']) {
    const p = previewArchive({ ledger, requestId: id });
    assert.ok(p.ok && !p.alreadyArchived);
    assert.equal(p.scope, 'request');
    assert.equal(p.count, 1);
    assert.deepEqual(p.requestIds, [id]);
    const res = confirmArchive({ ledger, requestId: id, selectionHash: p.selectionHash });
    assert.equal(res.ok, true);
    assert.equal(visibleIds(ledger).includes(id), false);
  }
  assert.equal(visibleIds(ledger).includes('u-real'), true, 'other sessions survive request-level archive');
  const realPreview = previewArchive({ ledger, requestId: 'u-real' });
  assert.ok(realPreview.ok);
  assert.equal(realPreview.scope, 'source_session');
});

test('archive: unresolved source approvals block the whole scope until decided or source-closed', () => {
  const ledger = freshLedger();
  unit(ledger, 'ap-normal', { source: 'dsh', sourceRef: { sessionId: 'ap-s1' } });
  const appr = approvalReq('appr-1', 'ap-s1');
  ledger.append({ kind: 'request_received', at: appr.receivedAt!, request: appr });
  let p = previewArchive({ ledger, requestId: 'ap-normal' });
  assert.ok(p.ok && !p.alreadyArchived);
  assert.equal(p.scope, 'source_session');
  assert.equal(p.count, 2);
  assert.deepEqual(p.blockers.map(b => b.kind), ['pending_approval']);
  let res = confirmArchive({ ledger, requestId: 'ap-normal', selectionHash: p.selectionHash });
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.code, 'archive_blocked');
  assert.equal(ledger.all().some(e => e.kind === 'archive'), false, 'blocked confirm appends nothing');
  const baseRes = { id: 'res-1', requestId: appr.id, verb: 'allow_once', by: 'user' as const, capability: 'dsh.approval', attempt: 1, idempotencyKey: 'k1', at: '2026-12-16T00:02:00.000Z' };
  ledger.append({ kind: 'resolution', at: baseRes.at, resolution: { ...baseRes, status: 'submitted' } });
  p = previewArchive({ ledger, requestId: 'ap-normal' });
  assert.ok(p.ok);
  assert.deepEqual(p.blockers.map(b => b.kind), ['awaiting_source_ack']);
  res = confirmArchive({ ledger, requestId: 'ap-normal', selectionHash: p.selectionHash });
  assert.equal(res.ok, false);
  ledger.append({ kind: 'resolution', at: baseRes.at, resolution: { ...baseRes, status: 'failed' } });
  p = previewArchive({ ledger, requestId: 'ap-normal' });
  assert.ok(p.ok);
  assert.equal(p.blockers.length, 1);
  res = confirmArchive({ ledger, requestId: 'ap-normal', selectionHash: p.selectionHash });
  assert.equal(res.ok, false);
  ledger.append({ kind: 'resolution', at: '2026-12-16T00:03:00.000Z', resolution: { ...baseRes, status: 'succeeded', settledAt: '2026-12-16T00:03:00.000Z', receipt: { at: '2026-12-16T00:03:00.000Z', source: 'dsh', outcome: 'allowed-once' } } });
  p = previewArchive({ ledger, requestId: 'ap-normal' });
  assert.ok(p.ok);
  assert.deepEqual(p.blockers, []);
  res = confirmArchive({ ledger, requestId: 'ap-normal', selectionHash: p.selectionHash });
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.count, 2);
  assert.equal(visibleIds(ledger).includes(appr.id), false);

  // A live broker pending id blocks even without an approval-shaped request.
  const l2 = freshLedger();
  unit(l2, 'live-normal', { source: 'dsh', sourceRef: { sessionId: 'live-s1' } });
  unit(l2, 'live-pending', { source: 'dsh', sourceRef: { sessionId: 'live-s1' } });
  const broker: any = { has: (id: string) => id === 'live-pending', pendingIds: () => ['live-pending'] };
  const bp = previewArchive({ ledger: l2, requestId: 'live-normal', broker });
  assert.ok(bp.ok);
  assert.deepEqual(bp.blockers, [{ requestId: 'live-pending', kind: 'pending_approval' }]);
  assert.equal(confirmArchive({ ledger: l2, requestId: 'live-normal', selectionHash: bp.selectionHash, broker }).ok, false);
  assert.equal(l2.all().some(e => e.kind === 'archive'), false);
  // Source-side cancellation/timeout closes the blocker.
  const l3 = freshLedger();
  unit(l3, 'cancel-normal', { source: 'dsh', sourceRef: { sessionId: 'cancel-s1' } });
  const appr2 = approvalReq('appr-2', 'cancel-s1');
  l3.append({ kind: 'request_received', at: appr2.receivedAt!, request: appr2 });
  l3.append({ kind: 'resolution', at: '2026-12-16T00:04:00.000Z', resolution: { ...baseRes, id: 'res-2', requestId: appr2.id, status: 'cancelled', verb: undefined, by: undefined } });
  const cp = previewArchive({ ledger: l3, requestId: 'cancel-normal' });
  assert.ok(cp.ok);
  assert.deepEqual(cp.blockers, []);
  assert.equal(confirmArchive({ ledger: l3, requestId: 'cancel-normal', selectionHash: cp.selectionHash }).ok, true);
});
test('archive: merged units are archived whole or blocked; cross-session merges are refused', () => {
  // Same-session merged unit: the session archive covers every member.
  const l1 = freshLedger();
  const m1 = req('m1', { source: 'dsh', sourceRef: { sessionId: 'merge-s1' } });
  const m2 = req('m2', { source: 'dsh', summary: 'm2', sourceRef: { sessionId: 'merge-s1' } });
  l1.append({ kind: 'request_received', at: m1.receivedAt!, request: m1 });
  l1.append({ kind: 'request_received', at: m2.receivedAt!, request: m2 });
  const ma = baseAlloc('m1', { requestIds: ['m1', 'm2'], mergedFrom: ['m2'] });
  const md = attachDistinction(m1, frame, ma);
  l1.append({ kind: 'allocation', at: ma.decidedAt, allocation: ma });
  l1.append({ kind: 'distinction', at: md.at, distinction: md });
  const mp = previewArchive({ ledger: l1, requestId: 'm1' });
  assert.ok(mp.ok);
  assert.deepEqual(mp.requestIds, ['m1', 'm2']);
  assert.deepEqual(mp.blockers, []);
  const mr = confirmArchive({ ledger: l1, requestId: 'm1', selectionHash: mp.selectionHash });
  assert.equal(mr.ok, true);
  if (mr.ok) assert.equal(mr.count, 2);
  assert.equal(visibleIds(l1).includes('m1'), false);
  assert.equal(visibleIds(l1).includes('m2'), false);

  // Cross-session merged unit: archiving either session is blocked, never mis-archives the other.
  const l2 = freshLedger();
  const c1 = req('c1', { source: 'dsh', summary: 'same ask', sourceRef: { sessionId: 'cross-a' } });
  const c2 = req('c2', { source: 'dsh', summary: 'same ask', sourceRef: { sessionId: 'cross-b' } });
  l2.append({ kind: 'request_received', at: c1.receivedAt!, request: c1 });
  l2.append({ kind: 'request_received', at: c2.receivedAt!, request: c2 });
  const ca = baseAlloc('c1', { requestIds: ['c1', 'c2'], mergedFrom: ['c2'] });
  const cd = attachDistinction(c1, frame, ca);
  l2.append({ kind: 'allocation', at: ca.decidedAt, allocation: ca });
  l2.append({ kind: 'distinction', at: cd.at, distinction: cd });
  for (const id of ['c1', 'c2']) {
    const p = previewArchive({ ledger: l2, requestId: id });
    assert.ok(p.ok);
    assert.equal(p.scope, 'source_session');
    assert.deepEqual(p.blockers.map(b => b.kind), ['merged_unit_split']);
    const res = confirmArchive({ ledger: l2, requestId: id, selectionHash: p.selectionHash });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, 'archive_blocked');
  }
  assert.equal(l2.all().some(e => e.kind === 'archive'), false);
  assert.ok(visibleIds(l2).includes('c1'), 'the merged unit stays visible');
  assert.equal(archivedRequestIds(l2.all()).has('c1'), false);
  assert.equal(archivedRequestIds(l2.all()).has('c2'), false, 'no foreign-session member was archived');
  assert.equal(findDuplicate(c2, l2.all()), null, 'a new same-summary request from another session must not merge into a cross-session unit');
  // Positive control: exact same session key still merges.
  const l2b = freshLedger();
  const d1 = req('d1', { source: 'dsh', summary: 'same ask', sourceRef: { sessionId: 'same-s' } });
  const d2 = req('d2', { source: 'dsh', summary: 'same ask', sourceRef: { sessionId: 'same-s' } });
  l2b.append({ kind: 'request_received', at: d1.receivedAt!, request: d1 });
  l2b.append({ kind: 'request_received', at: d2.receivedAt!, request: d2 });
  const da = baseAlloc('d1', { requestIds: ['d1'] });
  l2b.append({ kind: 'allocation', at: da.decidedAt, allocation: da });
  assert.ok(findDuplicate(d2, l2b.all()), 'same-session duplicate is still a merge candidate');

  // Keyless merged unit blocks request-level archive (never split).
  const l3 = freshLedger();
  const k1 = req('k1', { source: 'dsh' });
  const k2 = req('k2', { source: 'dsh' });
  l3.append({ kind: 'request_received', at: k1.receivedAt!, request: k1 });
  l3.append({ kind: 'request_received', at: k2.receivedAt!, request: k2 });
  const ka = baseAlloc('k1', { requestIds: ['k1', 'k2'], mergedFrom: ['k2'] });
  const kd = attachDistinction(k1, frame, ka);
  l3.append({ kind: 'allocation', at: ka.decidedAt, allocation: ka });
  l3.append({ kind: 'distinction', at: kd.at, distinction: kd });
  const kp = previewArchive({ ledger: l3, requestId: 'k1' });
  assert.ok(kp.ok);
  assert.equal(kp.scope, 'request');
  assert.equal(kp.count, 1);
  assert.deepEqual(kp.blockers.map(b => b.kind), ['merged_unit_split']);
  assert.equal(confirmArchive({ ledger: l3, requestId: 'k1', selectionHash: kp.selectionHash }).ok, false);
});

test('archive: held strip preview/confirm sweeps sessions, keeps legacy held read-only, and is atomic', () => {
  const ledger = freshLedger();
  held(ledger, 'h1', { source: 'dsh', sourceRef: { sessionId: 'h-s1' } });
  held(ledger, 'h2', { source: 'dsh', sourceRef: { sessionId: 'h-s1' } });
  unit(ledger, 'h-active', { source: 'dsh', sourceRef: { sessionId: 'h-s1' } });
  held(ledger, 'h3', { source: 'dsh' });
  const legacyReq = req('h-legacy', { source: 'dsh', summary: 'legacy held', sourceRef: { sessionId: 'h-s1' } });
  ledger.append({ kind: 'request_received', at: legacyReq.receivedAt!, request: legacyReq });
  ledger.append({ kind: 'allocation', at: '2026-12-10T00:00:00.000Z', allocation: baseAlloc('h-legacy', { reason: ATTN_UNAVAILABLE_REASON, decidedAt: '2026-12-10T00:00:00.000Z' }) });
  const plan = planHeldArchive({ ledger });
  const sessionGroup = plan.groups.find(g => g.scope === 'source_session');
  assert.ok(sessionGroup);
  assert.equal(sessionGroup.source, 'dsh');
  assert.equal(sessionGroup.sessionId, 'h-s1');
  assert.deepEqual(sessionGroup.requestIds, ['h-active', 'h1', 'h2']);
  assert.equal(sessionGroup.heldCount, 2);
  assert.equal(sessionGroup.count, 3);
  const requestGroup = plan.groups.find(g => g.scope === 'request');
  assert.ok(requestGroup);
  assert.deepEqual(requestGroup.requestIds, ['h3']);
  assert.equal(plan.totalCount, 4);
  assert.deepEqual(plan.blockers, []);
  assert.equal(sessionGroup.requestIds.includes('h-legacy'), false, 'mixed session sweep excludes legacy read-only held');
  assert.equal(requestGroup.requestIds.includes('h-legacy'), false);
  const legacyPreview = previewArchive({ ledger, requestId: 'h-legacy' });
  assert.equal(legacyPreview.ok, false);
  if (!legacyPreview.ok) assert.equal(legacyPreview.code, 'archive_readonly_held');
  const directLegacy = confirmArchive({ ledger, requestId: 'h-legacy', selectionHash: 'x' });
  assert.equal(directLegacy.ok, false);
  if (!directLegacy.ok) assert.equal(directLegacy.code, 'archive_readonly_held');
  const stale = confirmHeldArchive({ ledger, selectionHash: 'stale' });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, 'archive_selection_changed');
  const res = confirmHeldArchive({ ledger, selectionHash: plan.selectionHash, now: new Date('2026-12-16T02:00:00.000Z') });
  assert.equal(res.ok, true);
  if (res.ok) { assert.equal(res.count, 4); assert.equal(res.groups, 2); }
  const archiveEvents = ledger.all().filter((e): e is any => e.kind === 'archive');
  assert.equal(archiveEvents.length, 2);
  assert.ok(archiveEvents.every(e => e.reason === 'manual_archive' && e.actor === 'user'));
  const hs = heldState(ledger.all());
  assert.equal(hs.newHeld, 0);
  assert.equal(hs.legacy, 1, 'legacy held remains read-only and unarchived');
  assert.equal(archivedRequestIds(ledger.all()).has('h-legacy'), false, 'legacy held is never part of an archive event');
  assert.equal(hs.archivedIds.has('h1'), true);
  assert.equal(visibleIds(ledger).includes('h-active'), false, 'session archive sweeps the active sibling, not only held events');
  const lenAfterArchive = ledger.all().length;
  assert.equal(releaseHeldRequests({ ledger, frame, requestIds: ['h1'] }).released, 0, 'archived held cannot be released');
  assert.equal(ledger.all().length, lenAfterArchive, 'archived held release appends nothing');
  const explicitLegacy = planHeldArchive({ ledger, requestIds: ['h-legacy'] });
  assert.equal(explicitLegacy.totalCount, 0);
  assert.equal(explicitLegacy.skipped, 1);
  const emptyConfirm = confirmHeldArchive({ ledger, requestIds: ['h-legacy'], selectionHash: explicitLegacy.selectionHash });
  assert.equal(emptyConfirm.ok, false);
});

test('archive: historical local cleanup groups legacy absorb and new no-attention by session, skips blocked groups', () => {
  const ledger = freshLedger();
  unit(ledger, 'old-s1-a', { source: 'dsh', class: 'outcome', kind: 'status', sourceRef: { sessionId: 'old-s1' } }, { disposition: 'absorb', visibility: 'absorbed', form: 'batch', reason: 'outcome absorbed' });
  unit(ledger, 'old-s1-active', { source: 'dsh', sourceRef: { sessionId: 'old-s1' } });
  unit(ledger, 'old-s2', { source: 'dsh', class: 'outcome', kind: 'status', sourceRef: { sessionId: 'old-s2' } }, { disposition: 'accept', visibility: 'absorbed', form: 'batch', reason: 'low-risk outcome: local record', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } });
  unit(ledger, 'old-none', { source: 'dsh', class: 'outcome', kind: 'status' }, { disposition: 'absorb', visibility: 'absorbed', form: 'batch', reason: 'outcome absorbed' });
  held(ledger, 'old-held', { source: 'dsh' });
  unit(ledger, 'old-blk', { source: 'dsh', class: 'outcome', kind: 'status', sourceRef: { sessionId: 'old-blk-s' } }, { disposition: 'absorb', visibility: 'absorbed', form: 'batch', reason: 'outcome absorbed' });
  const blkApproval = approvalReq('blk-1', 'old-blk-s');
  ledger.append({ kind: 'request_received', at: blkApproval.receivedAt!, request: blkApproval });
  const beforeReport = buildReport(ledger.all(), frame, 7, now);
  assert.equal(beforeReport.absorbed, 4);
  const plan = planLegacyLocalArchive({ ledger });
  assert.equal(plan.totalCount, 4);
  assert.equal(plan.groups.length, 3);
  const g1 = plan.groups.find(g => g.sessionId === 'old-s1');
  assert.ok(g1);
  assert.deepEqual(g1.requestIds, ['old-s1-a', 'old-s1-active'], 'session group sweeps the active sibling');
  const g2 = plan.groups.find(g => g.sessionId === 'old-s2');
  assert.ok(g2);
  assert.deepEqual(g2.requestIds, ['old-s2']);
  const gr = plan.groups.find(g => g.scope === 'request');
  assert.ok(gr);
  assert.deepEqual(gr.requestIds, ['old-none']);
  assert.equal(plan.blockedGroups.length, 1, 'blocked session is not in the executable plan');
  assert.ok(plan.blockedGroups[0].blockers.some(b => b.kind === 'pending_approval'));
  const len = ledger.all().length;
  const stale = confirmLegacyLocalArchive({ ledger, selectionHash: 'stale' });
  assert.equal(stale.ok, false);
  assert.equal(ledger.all().length, len);
  const res = confirmLegacyLocalArchive({ ledger, selectionHash: plan.selectionHash, now: new Date('2026-12-16T03:00:00.000Z') });
  assert.equal(res.ok, true);
  if (res.ok) { assert.equal(res.count, 4); assert.equal(res.groups, 3); assert.equal(res.blockedGroups, 1); }
  const events = ledger.all().filter((e): e is any => e.kind === 'archive');
  assert.equal(events.length, 3);
  assert.ok(events.every(e => e.reason === 'legacy_local_cleanup' && e.actor === 'user' && typeof e.operationId === 'string' && e.operationId.length > 0));
  const ids = visibleIds(ledger);
  for (const id of ['old-s1-a', 'old-s1-active', 'old-s2', 'old-none']) assert.equal(ids.includes(id), false, id + ' archived');
  assert.ok(ids.includes('old-blk'), 'blocked historical session stays visible');
  assert.equal(ids.includes('dsh:approval:blk-1'), true);
  const afterReport = buildReport(ledger.all(), frame, 7, now);
  assert.equal(afterReport.absorbed, 1, 'archived historical local records leave the absorbed report count; blocked record remains');
  const after = planLegacyLocalArchive({ ledger });
  assert.equal(after.totalCount, 0, 'rerun finds no executable historical groups');
  assert.equal(heldState(ledger.all()).newHeld, 1, 'held request was not part of local no-attention cleanup');
});

test('archive: DSH tool_call legacy snapshots recover their stable session from the id and sweep with the session', () => {
  const ledger = freshLedger();
  unit(ledger, 'dsh:sess-A:turn_end:1', { source: 'dsh', sourceRef: { sessionId: 'sess-A' } });
  const toolReq = req('dsh:sess-A:tool:abc', { source: 'dsh', summary: 'DSH 请求批准：bash', sourceRef: undefined });
  ledger.append({ kind: 'request_received', at: toolReq.receivedAt!, request: toolReq });
  const a = baseAlloc('dsh:sess-A:tool:abc');
  const d = attachDistinction(toolReq, frame, a);
  ledger.append({ kind: 'allocation', at: a.decidedAt, allocation: a });
  ledger.append({ kind: 'distinction', at: d.at, distinction: d });
  unit(ledger, 'dsh:sess-B:turn_end:1', { source: 'dsh', sourceRef: { sessionId: 'sess-B' } });
  const p = previewArchive({ ledger, requestId: 'dsh:sess-A:tool:abc' });
  assert.ok(p.ok && !p.alreadyArchived);
  assert.equal(p.scope, 'source_session');
  assert.equal(p.sessionId, 'sess-A');
  assert.deepEqual(p.requestIds, ['dsh:sess-A:tool:abc', 'dsh:sess-A:turn_end:1']);
  assert.equal(p.requestIds.includes('dsh:sess-B:turn_end:1'), false);
  assert.equal(confirmArchive({ ledger, requestId: 'dsh:sess-A:tool:abc', selectionHash: p.selectionHash }).ok, true);
  assert.ok(visibleIds(ledger).includes('dsh:sess-B:turn_end:1'));
});

test('archive: Codex and Claude transcript legacy snapshots group by their stable id session', () => {
  const ledger = freshLedger();
  unit(ledger, 'codex:sess-C:t1:complete', { source: 'codex' }, { disposition: 'accept', form: 'batch', visibility: 'listed', reason: 'judge batch' });
  unit(ledger, 'codex:sess-C:t2:complete', { source: 'codex' }, { disposition: 'accept', form: 'batch', visibility: 'listed', reason: 'judge batch' });
  let p = previewArchive({ ledger, requestId: 'codex:sess-C:t1:complete' });
  assert.ok(p.ok && !p.alreadyArchived);
  assert.equal(p.scope, 'source_session');
  assert.equal(p.sessionId, 'sess-C');
  assert.deepEqual(p.requestIds, ['codex:sess-C:t1:complete', 'codex:sess-C:t2:complete']);
  unit(ledger, 'claude:cl-sid:uuidA:approval', { source: 'claude' });
  unit(ledger, 'claude:cl-sid:uuidB', { source: 'claude' });
  unit(ledger, 'claude:other-sid:uuidC', { source: 'claude' });
  p = previewArchive({ ledger, requestId: 'claude:cl-sid:uuidA:approval' });
  assert.ok(p.ok && !p.alreadyArchived);
  assert.equal(p.scope, 'source_session');
  assert.equal(p.sessionId, 'cl-sid');
  assert.deepEqual(p.requestIds, ['claude:cl-sid:uuidA:approval', 'claude:cl-sid:uuidB']);
  assert.equal(p.requestIds.includes('claude:other-sid:uuidC'), false);
});

test('archive: unconfirmed source acknowledgements block session archive', () => {
  const ledger = freshLedger();
  unit(ledger, 'ack-normal', { source: 'dsh', sourceRef: { sessionId: 'ack-s1' } });
  const appr = approvalReq('ack-appr', 'ack-s1');
  ledger.append({ kind: 'request_received', at: appr.receivedAt!, request: appr });
  const base = { id: 'res-ack', requestId: appr.id, verb: 'allow_once', by: 'user' as const, capability: 'dsh.approval', attempt: 1, idempotencyKey: 'ack-1', at: '2026-12-16T00:02:00.000Z' };
  ledger.append({ kind: 'resolution', at: base.at, resolution: { ...base, status: 'submitted', receipt: { at: base.at, source: 'dsh', outcome: 'allowed-once' } } });
  let p = previewArchive({ ledger, requestId: 'ack-normal' });
  assert.ok(p.ok);
  assert.deepEqual(p.blockers.map(b => b.kind), ['awaiting_source_ack']);
  ledger.append({ kind: 'resolution', at: '2026-12-16T00:02:30.000Z', resolution: { ...base, status: 'timeout', settledAt: '2026-12-16T00:02:30.000Z', receipt: { at: '2026-12-16T00:02:30.000Z', source: 'dsh', outcome: 'allowed-once' }, error: 'source acknowledgement timeout' } });
  p = previewArchive({ ledger, requestId: 'ack-normal' });
  assert.ok(p.ok);
  assert.deepEqual(p.blockers.map(b => b.kind), ['awaiting_source_ack'], 'acked-timeout after a Hozo decision still blocks');
  assert.equal(confirmArchive({ ledger, requestId: 'ack-normal', selectionHash: p.selectionHash }).ok, false);
  // A succeeded decision without a source receipt is also not terminal.
  const l2 = freshLedger();
  unit(l2, 'noreceipt-normal', { source: 'dsh', sourceRef: { sessionId: 'nr-s1' } });
  const appr2 = approvalReq('nr-appr', 'nr-s1');
  l2.append({ kind: 'request_received', at: appr2.receivedAt!, request: appr2 });
  l2.append({ kind: 'resolution', at: '2026-12-16T00:03:00.000Z', resolution: { ...base, id: 'res-nr', requestId: appr2.id, status: 'succeeded', settledAt: '2026-12-16T00:03:00.000Z' } });
  const nr = previewArchive({ ledger: l2, requestId: 'noreceipt-normal' });
  assert.ok(nr.ok);
  assert.deepEqual(nr.blockers.map(b => b.kind), ['awaiting_source_ack']);
  // Source-side timeout/cancel without a Hozo decision is terminal and allows archive.
  const l3 = freshLedger();
  unit(l3, 'srctimeout-normal', { source: 'dsh', sourceRef: { sessionId: 'st-s1' } });
  const appr3 = approvalReq('st-appr', 'st-s1');
  l3.append({ kind: 'request_received', at: appr3.receivedAt!, request: appr3 });
  l3.append({ kind: 'resolution', at: '2026-12-16T00:04:00.000Z', resolution: { id: 'res-st', requestId: appr3.id, capability: 'dsh.approval', status: 'timeout', attempt: 1, idempotencyKey: 'st-1', at: '2026-12-16T00:04:00.000Z', settledAt: '2026-12-16T00:04:00.000Z', error: 'source timeout' } });
  const st = previewArchive({ ledger: l3, requestId: 'srctimeout-normal' });
  assert.ok(st.ok);
  assert.deepEqual(st.blockers, []);
});

test('archive: archived deliveries leave active budget/spend counts', () => {
  const ledger = freshLedger();
  unit(ledger, 'spent', {}, { form: 'now', visibility: 'surfaced' });
  ledger.append({ kind: 'delivery', at: now.toISOString(), requestId: 'spent', form: 'now' });
  unit(ledger, 'spent-batch', {}, { form: 'batch', visibility: 'listed' });
  ledger.append({ kind: 'delivery', at: now.toISOString(), requestId: 'spent-batch', form: 'batch' });
  const before = computeSpend(ledger.all(), frame, now);
  assert.equal(before.deepUsed, 1);
  assert.equal(before.glanceUsed, 1);
  assert.equal(before.total, 2);
  const p = previewArchive({ ledger, requestId: 'spent' });
  assert.ok(p.ok && !p.alreadyArchived);
  assert.equal(confirmArchive({ ledger, requestId: 'spent', selectionHash: p.selectionHash }).ok, true);
  const after = computeSpend(ledger.all(), frame, now);
  assert.equal(after.deepUsed, 0, 'archived now-delivery no longer consumes active deep budget');
  assert.equal(after.glanceUsed, 1);
  assert.equal(after.total, 1);
});

test('archive: new archive and legacy held_archive form one archived-id overlay', () => {
  const ledger = freshLedger();
  unit(ledger, 'legacy-held-archived');
  ledger.append({ kind: 'held_archive', at: '2026-12-16T00:05:00.000Z', requestId: 'legacy-held-archived' });
  unit(ledger, 'normal');
  assert.equal(visibleIds(ledger).includes('legacy-held-archived'), false);
  assert.ok(visibleIds(ledger).includes('normal'));
  const ids = archivedRequestIds(ledger.all());
  assert.equal(ids.has('legacy-held-archived'), true);
  const p = previewArchive({ ledger, requestId: 'legacy-held-archived' });
  assert.ok(p.ok);
  assert.equal(p.alreadyArchived, true);
});

test('archive: CLI archive-legacy dry-runs, requires --yes, appends legacy cleanup once, and refuses archived mutations', () => {
  const ledger = freshLedger();
  unit(ledger, 'cli-old-s1', { source: 'dsh', class: 'outcome', kind: 'status', sourceRef: { sessionId: 'cli-s1' } }, { disposition: 'absorb', visibility: 'absorbed', form: 'batch', reason: 'outcome absorbed' });
  unit(ledger, 'cli-active', { source: 'dsh', sourceRef: { sessionId: 'cli-s1' } });
  unit(ledger, 'cli-keep', { source: 'dsh' });
  const tmp = join(mkdtempSync(join(tmpdir(), 'hozo-archive-cli-')), 'frame.md');
  writeFrame(tmp, { goal: 'g', doneWhen: 'd', never: [] });
  const before = ledger.all().length;
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const env = { ...process.env, HOZO_LEDGER: ledger.filePath, HOZO_FRAME: tmp, HOZO_ATTENTION_DIR: join(dirname(ledger.filePath), 'home'), HOZO_CONFIG: join(dirname(ledger.filePath), 'missing.config.json') };
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...args], { cwd: root, env, encoding: 'utf8', timeout: 60000 });
  const dry = run('archive-legacy');
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  const dryText = dry.stdout.slice(dry.stdout.indexOf('{'));
  const dryJson = JSON.parse(dryText);
  assert.equal(dryJson.applied, false);
  assert.equal(dryJson.totalCount, 2);
  assert.equal(dryJson.groups.length, 1);
  assert.equal(ledger.all().length, before, 'dry-run writes nothing');
  const applied = run('archive-legacy', '--yes');
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const events = ledger.all().filter((e): e is any => e.kind === 'archive');
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, 'legacy_local_cleanup');
  assert.equal(events[0].actor, 'user');
  assert.deepEqual(events[0].requestIds, ['cli-active', 'cli-old-s1']);
  assert.ok(typeof events[0].operationId === 'string' && events[0].operationId.length > 0);
  const len = ledger.all().length;
  const rerun = run('archive-legacy', '--yes');
  assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
  const rerunJson = JSON.parse(rerun.stdout.slice(rerun.stdout.indexOf('{')));
  assert.equal(rerunJson.nothingToArchive, true);
  assert.equal(ledger.all().length, len);
  const digest = run('digest');
  assert.equal(digest.status, 0, digest.stdout + digest.stderr);
  assert.match(digest.stdout, /allocations: 1/, 'CLI digest allocation count excludes archived allocations');
  assert.equal(/absorb\/batch/.test(digest.stdout), false, 'archived legacy allocation disappears from cross-tab counts');
  assert.match(digest.stdout, /accept\/now: 1/);
  const inbox = run('inbox', '--json');
  assert.equal(inbox.status, 0, inbox.stdout + inbox.stderr);
  const inboxJson = JSON.parse(inbox.stdout.slice(inbox.stdout.indexOf('[')));
  assert.deepEqual(inboxJson.map((x: any) => x.allocation.requestIds[0]), ['cli-keep'], 'CLI inbox hides archived request and keeps active request');
  const denied = run('defer', '--id', 'cli-active');
  assert.notEqual(denied.status, 0, 'archived id cannot be deferred from CLI');
  assert.match(denied.stderr, /archived/);
  assert.equal(ledger.all().length, len, 'refused CLI mutation appends nothing');
});

test('archive: L2 proposals cannot be proposed or confirmed for an archived request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-archive-l2-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  unit(ledger, 'l2-arch');
  const prepared = { requestId: 'l2-arch', kind: 'decision_brief' as const, content: 'draft', createdAt: '2026-12-16T00:00:00.000Z' };
  const proposal = proposeL2('l2-arch', prepared, 'send_message', { text: 'execute me' }, ledger, { ttlMinutes: 60 });
  assert.equal(proposal.status, 'proposed');
  assert.ok(proposal.token);
  const p = previewArchive({ ledger, requestId: 'l2-arch' });
  assert.ok(p.ok && !p.alreadyArchived);
  assert.equal(confirmArchive({ ledger, requestId: 'l2-arch', selectionHash: p.selectionHash }).ok, true);
  const len = ledger.all().length;
  const confirmed = confirmL2(proposal.token!, ledger, { workspace: dir });
  assert.equal(confirmed.status, 'denied');
  assert.match(confirmed.reason ?? '', /archived/);
  assert.equal(ledger.all().length, len, 'archived L2 confirmation writes no action/outbox');
  const lateProposal = proposeL2('l2-arch', prepared, 'send_message', { text: 'after archive' }, ledger);
  assert.equal(lateProposal.status, 'denied');
  assert.match(lateProposal.reason ?? '', /archived/);
  assert.equal(ledger.all().length, len, 'archived L2 proposal writes nothing');
});

test('archive: debt sentinel counts only active deferred records', () => {
  const ledger = freshLedger();
  unit(ledger, 'debt-a', {}, { form: 'defer', visibility: 'listed', decidedAt: '2026-11-01T00:00:00.000Z' });
  unit(ledger, 'debt-b', {}, { form: 'defer', visibility: 'listed', decidedAt: '2026-11-01T00:00:00.000Z' });
  const at = new Date('2026-12-16T10:00:00.000Z');
  const before = dueSentinels(ledger.all(), at).find(s => s.id.startsWith('sentinel:debt:'));
  assert.ok(before);
  assert.match(before!.summary, /2 条延后/);
  const pa = previewArchive({ ledger, requestId: 'debt-a' });
  assert.ok(pa.ok && !pa.alreadyArchived);
  assert.equal(confirmArchive({ ledger, requestId: 'debt-a', selectionHash: pa.selectionHash }).ok, true);
  const mid = dueSentinels(ledger.all(), at).find(s => s.id.startsWith('sentinel:debt:'));
  assert.ok(mid);
  assert.match(mid!.summary, /1 条延后/, 'archived deferred record leaves the debt sentinel count');
  const pb = previewArchive({ ledger, requestId: 'debt-b' });
  assert.ok(pb.ok && !pb.alreadyArchived);
  assert.equal(confirmArchive({ ledger, requestId: 'debt-b', selectionHash: pb.selectionHash }).ok, true);
  assert.equal(dueSentinels(ledger.all(), at).some(s => s.id.startsWith('sentinel:debt:')), false, 'no debt sentinel when every deferred record is archived');
});

test('archive: Claude AskUserQuestion is a source decision; submitted blocks until tool_executed evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-archive-claude-question-'));
  try {
    const ledger = new Ledger(join(dir, 'l.jsonl'));
    const request = {
      id: 'claude-question:sess-q:toolu_1', source: 'claude' as const, summary: 'Claude 提问：Pick?', class: 'decide' as const, priority: 2, noMerge: true,
      sourceRef: { hookEventName: 'PreToolUse', sessionId: 'sess-q', toolName: 'AskUserQuestion', toolUseId: 'toolu_1', questions: [{ id: 'q1', question: 'Pick?', options: [{ label: 'A' }] }] },
      receivedAt: now.toISOString(),
    };
    ledger.append({ kind: 'request_received', at: now.toISOString(), request });
    let p = previewArchive({ ledger, requestId: request.id });
    assert.ok(p.ok && !p.alreadyArchived);
    assert.deepEqual(p.blockers.map(b => b.kind), ['pending_approval']);
    const base = { id: 'res-claude-q', requestId: request.id, verb: 'answer', by: 'user' as const, capability: 'claude.question', attempt: 1, idempotencyKey: request.id + ':answer:1', at: now.toISOString(), choice: { questionCount: 1, customCount: 0, choiceDiffered: false } };
    ledger.append({ kind: 'resolution', at: base.at, resolution: { ...base, status: 'submitted' } });
    p = previewArchive({ ledger, requestId: request.id });
    assert.ok(p.ok);
    assert.deepEqual(p.blockers.map(b => b.kind), ['awaiting_source_ack'], 'submitted Claude question blocks archive');
    assert.equal(confirmArchive({ ledger, requestId: request.id, selectionHash: p.selectionHash }).ok, false);
    ledger.append({ kind: 'resolution', at: now.toISOString(), resolution: { ...base, status: 'succeeded', settledAt: now.toISOString(), receipt: { at: now.toISOString(), source: 'claude', outcome: 'tool_executed' } } });
    p = previewArchive({ ledger, requestId: request.id });
    assert.ok(p.ok);
    assert.deepEqual(p.blockers, [], 'matching tool_executed evidence is terminal for archive');
    assert.equal(confirmArchive({ ledger, requestId: request.id, selectionHash: p.selectionHash }).ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
