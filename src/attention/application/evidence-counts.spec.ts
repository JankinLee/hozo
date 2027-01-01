import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { ingestRequest } from './ingest.js';
import { normalizeDshEvent } from '../adapters/integrations/dsh.js';
import { writeFrame } from './bootstrap.js';
import { loadFrame } from './frame.js';
import { buildReport } from '../core/report.js';
import { statusPayload } from '../transport/ui-read-model.js';
import { selfUseStatus } from './selfuse.js';
import { buildObservabilityPayload } from './observability.js';
import { fallbackFrameDraft, recentRequestSamples } from './frame-draft.js';
import { startLearningOptimization } from './learning.js';
import type { AttentionRequest, Frame, LedgerEvent } from '../core/types.js';

const ingestFrame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [],
  outOfScope: ['纯通知'], never: ['未 @ 我 的群消息'], notManaged: [],
  windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep' }], priorityRules: [],
  raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-04', 'P-ATTN-06'] }, autonomy: { level: 2 },
};

function coverage(events: LedgerEvent[]) {
  const times = events.map(e => (e as any).at).filter((at: unknown): at is string => typeof at === 'string').sort();
  return {
    ledger: { lines: events.length, parsed: events.length, badLines: 0, firstAt: times[0] ?? null, lastAt: times[times.length - 1] ?? null },
    spans: { lines: 0, parsed: 0, badLines: 0, firstAt: null, lastAt: null },
    usage: { lines: 0, parsed: 0, badLines: 0, firstTs: null, lastTs: null },
    traces: { count: 0 }, firstRecordAt: times[0] ?? null, lastRecordAt: times[times.length - 1] ?? null,
  };
}

function receivedCounts(ledger: Ledger, events: LedgerEvent[], frame: Frame, framePath: string, now: Date, source: string) {
  const report = buildReport(events, frame, 7, now);
  const status: any = statusPayload(ledger, framePath);
  const selfUse = selfUseStatus({ startedAt: new Date(now.getTime() - 60_000).toISOString(), targetDays: 7 }, events, now);
  const obs = buildObservabilityPayload({ events, spans: [], usage: [], coverage: coverage(events), range: 'all', now });
  const placeholderFrame: Frame = { ...frame, goal: [{ id: 'g1', text: '待填', doneWhen: '待填' }] };
  const draft = fallbackFrameDraft(placeholderFrame, events);
  const proposal = {
    id: 'proposal:evidence-counts', target: 'window' as const, type: 'wrong_time' as const, count: 1,
    regretIds: ['x'], sources: [source], signals: ['ignore' as const], confidence: 'medium' as const,
    suggestedChange: 'x', requiresHumanConfirm: true as const,
  };
  const rec = startLearningOptimization(proposal, { events, frame, now, days: 1 });
  const evaluation = JSON.parse(rec.note!).evaluation;
  return {
    reportReceived: report.received,
    reportBySourceSum: report.bySource.reduce((n, item) => n + item.received, 0),
    reportBySource: report.bySource.find(item => item.source === source)?.received ?? 0,
    reportDailySum: report.daily.reduce((n, item) => n + item.received, 0),
    funnelReceived: status.funnel.received,
    selfuseRequests: selfUse.requests,
    selfuseMeetsRequests: selfUse.meetsRequests,
    selfuseComplete: selfUse.complete,
    obsReceived: obs.overview.received,
    obsReceivedEvents: obs.overview.receivedEvents,
    obsBucketReceived: obs.overview.buckets.reduce((n: number, bucket: any) => n + bucket.received, 0),
    obsCounterReceived: obs.routing.counters.received,
    obsRowCount: obs.requests.total,
    obsHistoryReceived: obs.history.received,
    frameSampleCount: recentRequestSamples(events, 20).length,
    frameDraftRationale: draft.rationale.join(' | '),
    learningBaselineReceived: evaluation.baselineReceived,
  };
}

async function duplicateScenario(dir: string, withEvidence: boolean, at: string): Promise<{ ledger: Ledger; events: LedgerEvent[]; rawReceipts: number }> {
  const ledger = new Ledger(join(dir, withEvidence ? 'dup-with-evidence.jsonl' : 'dup-without-evidence.jsonl'));
  const first: AttentionRequest = {
    id: 'dup-a', source: 'test', summary: '同一信号', class: 'signal', priority: 1, receivedAt: at,
    ...(withEvidence ? { evidenceText: 'A'.repeat(500) + ' DUP_A_TAIL' } : {}),
  };
  const second: AttentionRequest = {
    id: 'dup-b', source: 'test', summary: '同一信号', class: 'signal', priority: 1, receivedAt: at,
    ...(withEvidence ? { evidenceText: 'B'.repeat(500) + ' DUP_B_TAIL' } : {}),
  };
  assert.equal((await ingestRequest(first, ingestFrame, ledger)).kind, 'ingested');
  const merged = await ingestRequest(second, ingestFrame, ledger);
  assert.equal(merged.kind, 'merged');
  const events = ledger.all();
  const rawReceipts = events.filter(e => e.kind === 'request_received').length;
  return { ledger, events, rawReceipts };
}

async function burstScenario(dir: string, withEvidence: boolean, at: string): Promise<{ ledger: Ledger; events: LedgerEvent[]; rawReceipts: number }> {
  const ledger = new Ledger(join(dir, withEvidence ? 'burst-with-evidence.jsonl' : 'burst-without-evidence.jsonl'));
  const mk = (turn: number, text: string, receivedAt: string): AttentionRequest => {
    const request = normalizeDshEvent({ kind: 'turn_end', session_id: 'sess-counts-burst', turn, reason: { kind: 'completed' }, text });
    if (!request) throw new Error('normalizeDshEvent returned null');
    request.receivedAt = receivedAt;
    return request;
  };
  const first = mk(1, withEvidence ? 'turn one ' + 'A'.repeat(450) + ' FIRST_BURST_TAIL' : 'first turn outcome', at);
  const second = mk(2, withEvidence ? 'turn two ' + 'B'.repeat(450) + ' SECOND_BURST_TAIL' : 'second turn outcome', new Date(Date.parse(at) + 1000).toISOString());
  assert.equal((await ingestRequest(first, ingestFrame, ledger)).kind, 'ingested');
  const merged = await ingestRequest(second, ingestFrame, ledger);
  assert.equal(merged.kind, 'merged');
  if (merged.kind === 'merged') assert.equal(merged.burst, true);
  const events = ledger.all();
  const rawReceipts = events.filter(e => e.kind === 'request_received').length;
  return { ledger, events, rawReceipts };
}

test('N:1 duplicate merge counts are identical with and without evidenceText across report/funnel/selfuse/observability/frame-draft/learning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-evidence-counts-dup-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const fp = join(dir, 'frame.md');
    writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
    const frame = loadFrame(fp);
    const now = new Date();
    const at = now.toISOString();
    const without = await duplicateScenario(dir, false, at);
    const withEvidence = await duplicateScenario(dir, true, at);
    assert.equal(without.rawReceipts, 2, 'N:1 without evidenceText writes raw target + incoming receipts');
    assert.equal(withEvidence.rawReceipts, 3, 'N:1 with evidenceText also writes the amended anchor snapshot');
    assert.ok(withEvidence.events.some(e => e.kind === 'request_received' && e.request.id === 'dup-a' && e.request.evidenceText?.includes('DUP_B_TAIL')), 'the amendment carries merged evidence');
    const countsWithout = receivedCounts(without.ledger, without.events, frame, fp, now, 'test');
    const countsWith = receivedCounts(withEvidence.ledger, withEvidence.events, frame, fp, now, 'test');
    assert.deepEqual(countsWith, countsWithout, 'evidenceText must not change any user-visible request count');
    assert.equal(countsWith.reportReceived, 2);
    assert.equal(countsWith.reportBySourceSum, 2);
    assert.equal(countsWith.reportBySource, 2);
    assert.equal(countsWith.reportDailySum, 2);
    assert.equal(countsWith.funnelReceived, 2);
    assert.equal(countsWith.selfuseRequests, 2);
    assert.equal(countsWith.selfuseMeetsRequests, false);
    assert.equal(countsWith.selfuseComplete, false);
    assert.equal(countsWith.obsReceived, 2);
    assert.equal(countsWith.obsReceivedEvents, 2, 'the amended snapshot is not a received event row');
    assert.equal(countsWith.obsBucketReceived, 2);
    assert.equal(countsWith.obsCounterReceived, 2);
    assert.equal(countsWith.obsRowCount, 2);
    assert.equal(countsWith.obsHistoryReceived, 2);
    assert.equal(countsWith.frameSampleCount, 2);
    assert.match(countsWith.frameDraftRationale, /读取了最近 2 条请求（test 2）/);
    assert.equal(countsWith.learningBaselineReceived, 2);
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('burst amendments do not inflate received counts with or without evidenceText', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-evidence-counts-burst-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const fp = join(dir, 'frame.md');
    writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
    const frame = loadFrame(fp);
    const now = new Date();
    const at = new Date(now.getTime() - 5000).toISOString();
    const without = await burstScenario(dir, false, at);
    const withEvidence = await burstScenario(dir, true, at);
    assert.equal(without.rawReceipts, 3, 'burst writes raw turn 1, raw turn 2 and the amended anchor snapshot');
    assert.equal(withEvidence.rawReceipts, 3, 'long evidence burst keeps the same raw/amendment event shape');
    const countsWithout = receivedCounts(without.ledger, without.events, frame, fp, now, 'dsh');
    const countsWith = receivedCounts(withEvidence.ledger, withEvidence.events, frame, fp, now, 'dsh');
    assert.deepEqual(countsWith, countsWithout, 'burst evidenceText must not change any user-visible request count');
    assert.equal(countsWith.reportReceived, 2, 'two distinct source turns, not three request_received rows');
    assert.equal(countsWith.reportBySourceSum, 2);
    assert.equal(countsWith.reportBySource, 2);
    assert.equal(countsWith.reportDailySum, 2);
    assert.equal(countsWith.funnelReceived, 2);
    assert.equal(countsWith.selfuseRequests, 2);
    assert.equal(countsWith.obsReceived, 2);
    assert.equal(countsWith.obsReceivedEvents, 2, 'the burst amendment is excluded from received event rows');
    assert.equal(countsWith.obsBucketReceived, 2);
    assert.equal(countsWith.obsCounterReceived, 2);
    assert.equal(countsWith.obsRowCount, 2);
    assert.equal(countsWith.obsHistoryReceived, 2);
    assert.equal(countsWith.frameSampleCount, 2);
    assert.match(countsWith.frameDraftRationale, /读取了最近 2 条请求（dsh 2）/);
    assert.equal(countsWith.learningBaselineReceived, 2);
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('self-use request threshold is not crossed by an N:1 merge amendment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-evidence-counts-threshold-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const fp = join(dir, 'frame.md');
    writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
    const frame = loadFrame(fp);
    const now = new Date();
    const at = now.toISOString();
    const ledger = new Ledger(join(dir, 'threshold.jsonl'));
    for (let i = 0; i < 17; i++) {
      ledger.append({ kind: 'request_received', at, request: { id: 'single-' + i, source: 'test', summary: 'single ' + i, class: 'signal', priority: 1 } });
    }
    const first: AttentionRequest = { id: 'dup-a', source: 'test', summary: '同一信号', class: 'signal', priority: 1, receivedAt: at, evidenceText: 'A'.repeat(500) + ' DUP_A_TAIL' };
    const second: AttentionRequest = { id: 'dup-b', source: 'test', summary: '同一信号', class: 'signal', priority: 1, receivedAt: at, evidenceText: 'B'.repeat(500) + ' DUP_B_TAIL' };
    assert.equal((await ingestRequest(first, ingestFrame, ledger)).kind, 'ingested');
    assert.equal((await ingestRequest(second, ingestFrame, ledger)).kind, 'merged');
    const events = ledger.all();
    const rawReceipts = events.filter(e => e.kind === 'request_received').length;
    assert.equal(rawReceipts, 20, '17 singles + target + incoming + amendment = 20 raw rows');
    const counts = receivedCounts(ledger, events, frame, fp, now, 'test');
    assert.equal(counts.reportReceived, 19);
    assert.equal(counts.funnelReceived, 19);
    assert.equal(counts.selfuseRequests, 19, 'distinct requests only; amendment is not a 20th request');
    assert.equal(counts.selfuseMeetsRequests, false, 'the 20-request self-use gate stays unmet');
    assert.equal(counts.selfuseComplete, false);
    assert.equal(counts.obsReceived, 19);
    assert.equal(counts.obsReceivedEvents, 19, 'raw rows minus amendment = 19 original receipts');
    assert.equal(counts.obsBucketReceived, 19);
    assert.equal(counts.obsRowCount, 19);
    assert.equal(counts.learningBaselineReceived, 19);
    assert.equal(counts.frameSampleCount, 19);
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
