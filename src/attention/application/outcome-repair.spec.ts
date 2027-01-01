import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../infrastructure/ledger.js';
import { attachDistinction, cutIntegrityIssues } from '../core/distinction.js';
import { repairLegacyOutcomeAllocations, findLegacyOutcomeCandidates, LEGACY_OUTCOME_POLICY_REASON } from './outcome-repair.js';
import { surfacePayload } from '../transport/ui-read-model.js';
import { DEFAULT_POLICY_IDS } from './policy.js';
import { ensureFrame, writeFrame } from './bootstrap.js';
import { loadFrame, updateFrameContent } from './frame.js';
import { startUiServer } from '../transport/ui.js';
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot, LedgerEvent } from '../core/types.js';

const NOW = new Date(2026, 11, 17, 20, 0, 0); // local 20:00 after the 09:30-11:00 window
const FRAME: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [{ id: 'g1', text: 'g', doneWhen: 'd' }],
  inScope: [], outOfScope: [], never: ['never-match'], notManaged: [],
  windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep', days: ['mon', 'tue', 'wed', 'thu', 'fri'] }],
  budget: { deepPerDay: 6, glancePerDay: 20, interruptionsPerHour: 3 }, priorityRules: [],
  raw: { policies: [...DEFAULT_POLICY_IDS] }, autonomy: { level: 2 },
};

function judgeFor(klass: AttentionRequest['class'] = 'outcome'): JudgeSnapshot {
  return { class: klass, priority: 1, kind: 'status', v: { disagreement: 0.1, monitor: 0.2, option: 0.1, risk: 0.1 }, form: 'batch', rationale: 'existing judge snapshot' };
}

function seedLegacy(ledger: Ledger, id: string, opts: { shown?: boolean; noJudge?: boolean; klass?: AttentionRequest['class']; reason?: string } = {}): AttentionRequest {
  const request: AttentionRequest = { id, source: 'dsh', summary: 'outcome ' + id, class: opts.klass ?? 'outcome', priority: 1, kind: 'status' };
  const judged = judgeFor(opts.klass ?? 'outcome');
  ledger.append({ kind: 'request_received', at: '2026-12-17T10:00:00.000Z', request });
  if (!opts.noJudge) ledger.append({ kind: 'judge', at: '2026-12-17T10:00:01.000Z', requestId: id, judged });
  const allocation: Allocation = {
    requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1,
    visibility: 'surfaced', mergedFrom: [], priorRefs: [], revision: 1, bucket: 'monitor',
    autonomy: { level: 2, capability: 'low_risk_decide', allowed: false },
    reason: opts.reason ?? LEGACY_OUTCOME_POLICY_REASON, decidedAt: '2026-12-17T10:00:02.000Z',
  };
  const distinction = attachDistinction(request, FRAME, allocation, 'rule', { judge: judged, judgeRef: 'judge:' + id + ':2026-12-17T10:00:01.000Z' });
  ledger.append({ kind: 'allocation', at: allocation.decidedAt, allocation });
  ledger.append({ kind: 'distinction', at: distinction.at, distinction });
  if (opts.shown) ledger.append({ kind: 'surfaced', at: '2026-12-17T10:01:00.000Z', requestId: id });
  return request;
}

function latestAllocation(events: LedgerEvent[], id: string): Allocation | undefined {
  let latest: Allocation | undefined;
  for (const e of events) {
    if (e.kind !== 'allocation' || !e.allocation.requestIds.includes(id)) continue;
    if (!latest || (e.allocation.revision ?? 0) >= (latest.revision ?? 0)) latest = e.allocation;
  }
  return latest;
}

test('candidate scan: only open outcome legacy-police accept/now allocations; skips closed/user-touched/non-outcome/no-judge', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-outcome-scan-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  seedLegacy(ledger, 'open-a');
  seedLegacy(ledger, 'open-b', { shown: true });
  seedLegacy(ledger, 'ignored'); ledger.append({ kind: 'ignore', at: '2026-12-17T10:02:00.000Z', requestId: 'ignored' });
  seedLegacy(ledger, 'acted'); ledger.append({ kind: 'acted', at: '2026-12-17T10:02:00.000Z', requestId: 'acted', form: 'now' });
  seedLegacy(ledger, 'delivered'); ledger.append({ kind: 'delivery', at: '2026-12-17T10:02:00.000Z', requestId: 'delivered', form: 'now' });
  seedLegacy(ledger, 'resolved'); ledger.append({ kind: 'resolution', at: '2026-12-17T10:02:00.000Z', resolution: { id: 'res-1', requestId: 'resolved', capability: 'dsh.approval', status: 'succeeded', attempt: 1, idempotencyKey: 'k1', at: '2026-12-17T10:02:00.000Z', by: 'user' } });
  seedLegacy(ledger, 'deferred'); ledger.append({ kind: 'defer', at: '2026-12-17T10:02:00.000Z', requestId: 'deferred', reason: 'later' });
  seedLegacy(ledger, 'resurfaced'); ledger.append({ kind: 'defer', at: '2026-12-17T10:02:00.000Z', requestId: 'resurfaced' }); ledger.append({ kind: 'resurface', at: '2026-12-17T10:03:00.000Z', requestId: 'resurfaced' });
  seedLegacy(ledger, 'non-outcome', { klass: 'decide' });
  seedLegacy(ledger, 'no-judge', { noJudge: true });
  seedLegacy(ledger, 'other-reason', { reason: 'outcome absorbed' });
  const scan = findLegacyOutcomeCandidates(ledger.all());
  assert.deepEqual(scan.candidates.map(c => c.requestId).sort(), ['open-a', 'open-b']);
  const reasons = Object.fromEntries(scan.skipped.map(s => [s.requestId, s.reason]));
  assert.equal(reasons.ignored, 'terminal:ignored');
  assert.equal(reasons.acted, 'terminal:delivered');
  assert.equal(reasons.delivered, 'terminal:delivered');
  assert.equal(reasons.resolved, 'terminal:resolved');
  assert.equal(reasons.deferred, 'terminal:deferred');
  assert.equal(reasons.resurfaced, 'terminal:open');
  assert.match(reasons['non-outcome'], /^judge-class:decide$/);
  assert.equal(reasons['no-judge'], 'no-judge');
  assert.equal('other-reason' in reasons, false);
});

test('dry-run does not write; apply appends revision+1 no-attention allocations with backup, preserves history, updates surface counts and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-outcome-apply-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  seedLegacy(ledger, 'open-a');
  seedLegacy(ledger, 'open-b', { shown: true });
  seedLegacy(ledger, 'ignored'); ledger.append({ kind: 'ignore', at: '2026-12-17T10:02:00.000Z', requestId: 'ignored' });
  const beforeText = readFileSync(ledger.filePath, 'utf8');
  const before = surfacePayload(ledger, FRAME, NOW);
  assert.equal(before.counts.upcoming, 1);
  assert.equal(before.counts.missed, 1);
  assert.equal(before.counts.handled, 0);
  assert.equal(before.counts.closed, 1);
  const judgesBefore = ledger.all().filter(e => e.kind === 'judge').length;

  const dry = repairLegacyOutcomeAllocations(ledger, FRAME, { now: NOW });
  assert.equal(dry.applied, false);
  assert.equal(dry.repaired.length, 2);
  assert.equal(readFileSync(ledger.filePath, 'utf8'), beforeText);
  assert.equal(readdirSync(dir).filter(n => n.includes('.bak-')).length, 0);

  const applied = repairLegacyOutcomeAllocations(ledger, FRAME, { now: NOW, apply: true, backupStamp: 'test-stamp' });
  assert.equal(applied.applied, true);
  assert.equal(applied.repaired.length, 2);
  assert.ok(applied.backupPath && existsSync(applied.backupPath));
  assert.equal(readFileSync(applied.backupPath!, 'utf8'), beforeText);
  const afterText = readFileSync(ledger.filePath, 'utf8');
  assert.ok(afterText.startsWith(beforeText), 'prior ledger bytes are preserved as an exact prefix');
  const events = ledger.all();
  for (const id of ['open-a', 'open-b']) {
    const old = events.filter(e => e.kind === 'allocation' && e.allocation.requestIds.includes(id) && e.allocation.revision === 1);
    assert.equal(old.length, 1, 'old allocation revision remains');
    const next = latestAllocation(events, id)!;
    assert.equal(next.revision, 2);
    assert.equal(next.disposition, 'accept');
    assert.equal(next.form, 'defer');
    assert.equal(next.visibility, 'absorbed');
    assert.equal(next.reason, 'low-risk outcome: local record');
    assert.equal(next.policyRef, 'P-ATTN-02');
    assert.equal(next.autonomy?.capability, 'low_risk_decide');
    assert.equal(next.autonomy?.allowed, true);
    assert.ok(events.some(e => e.kind === 'distinction' && e.distinction.id === 'cut:' + id + ':2'));
    assert.ok(events.some(e => e.kind === 'policy_hit' && e.requestId === id && e.policyId === 'P-ATTN-02'));
    assert.ok(events.some(e => e.kind === 'prepared' && e.requestId === id));
  }
  assert.equal(events.filter(e => e.kind === 'judge').length, judgesBefore, 'no new judge event/call');
  assert.deepEqual(cutIntegrityIssues(events), []);
  const ignored = latestAllocation(events, 'ignored')!;
  assert.equal(ignored.revision, 1, 'ignored item is untouched');
  assert.equal(ignored.disposition, 'accept');

  const after = surfacePayload(ledger, FRAME, NOW);
  assert.equal(after.counts.upcoming, 0);
  assert.equal(after.counts.missed, 0);
  assert.equal(after.counts.handled, 0);
  assert.equal(after.counts.digest, 2);
  assert.equal(after.counts.closed, 1);
  assert.equal(after.counts.totalRequests, before.counts.totalRequests);
  for (const id of ['open-a', 'open-b']) {
    const noAttention = after.groups.find(g => g.id === 'digest')!.items.find((i: any) => i.id === id);
    assert.ok(noAttention, 'repaired item moves to no-attention digest, not vanishing or handled');
    assert.equal(noAttention.reasonLabel, '低风险结果：无需关注');
  }

  const eventsLength = ledger.all().length;
  const again = repairLegacyOutcomeAllocations(ledger, FRAME, { now: NOW, apply: true, backupStamp: 'second' });
  assert.equal(again.applied, false);
  assert.deepEqual(again.repaired, []);
  assert.equal(ledger.all().length, eventsLength);
  assert.equal(readFileSync(ledger.filePath, 'utf8'), afterText);
  assert.equal(readdirSync(dir).filter(n => n.includes('.bak-')).length, 1);
});

test('frame gate: no re-decision while P-ATTN-02 is not confirmed or autonomy is below level 2', () => {
  const mk = () => {
    const dir = mkdtempSync(join(tmpdir(), 'hozo-outcome-gate-'));
    const ledger = new Ledger(join(dir, 'l.jsonl'));
    seedLegacy(ledger, 'gate-1');
    return ledger;
  };
  const noPolicy = mk();
  const r1 = repairLegacyOutcomeAllocations(noPolicy, { ...FRAME, raw: {} }, { now: NOW, apply: true });
  assert.equal(r1.applied, false);
  assert.equal(r1.candidates, 1);
  assert.deepEqual(r1.repaired, []);
  assert.ok(r1.skipped.some(s => s.reason === 'frame-not-ready'));
  assert.equal(latestAllocation(noPolicy.all(), 'gate-1')?.revision, 1);
  const low = mk();
  const r2 = repairLegacyOutcomeAllocations(low, { ...FRAME, autonomy: { level: 1 } }, { now: NOW, apply: true });
  assert.equal(r2.applied, false);
  assert.equal(latestAllocation(low.all(), 'gate-1')?.revision, 1);
});

test('UI/daemon startup auto-repair runs once, then no-ops on repaired items and fresh profiles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-outcome-auto-'));
  const fp = join(dir, 'frames', 'work.md');
  ensureFrame(fp);
  // Auto-repair is only authorized by a defined Frame, not by a fresh placeholder with default autonomy.
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: ['noise'] });
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { autonomy: { level: 1 } }));
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { autonomy: { level: 2 } }));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  seedLegacy(ledger, 'auto-open');
  const before = ledger.all().length;
  const ui1 = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), framePath: fp, token: 't' });
  await ui1.close();
  const afterFirst = ledger.all();
  assert.ok(afterFirst.length > before, 'startup auto-repair appended events');
  assert.equal(latestAllocation(afterFirst, 'auto-open')?.revision, 2);
  assert.equal(latestAllocation(afterFirst, 'auto-open')?.disposition, 'accept');
  const ui2 = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), framePath: fp, token: 't' });
  await ui2.close();
  assert.equal(ledger.all().length, afterFirst.length, 'second startup appends nothing');
});
test('startup auto-repair leaves a fresh handled-only ledger untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-outcome-fresh-'));
  const fp = join(dir, 'frames', 'work.md');
  ensureFrame(fp);
  // Auto-repair is only authorized by a defined Frame, not by a fresh placeholder with default autonomy.
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: ['noise'] });
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { autonomy: { level: 1 } }));
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { autonomy: { level: 2 } }));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  seedLegacy(ledger, 'fresh-handled', { reason: 'outcome absorbed' });
  const beforeText = readFileSync(ledger.filePath, 'utf8');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), framePath: fp, token: 't' });
  await ui.close();
  assert.equal(readFileSync(ledger.filePath, 'utf8'), beforeText, 'no candidate -> no writes');
});
