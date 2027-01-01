import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildObservabilityPayload, loadObservabilityPayload, parseObsRange, readObservabilityTrace } from './observability.js';
import { readJudgeSpanFile, summarizeJudgeSpans } from '../infrastructure/spans.js';
import { Ledger } from '../infrastructure/ledger.js';
import { startUiServer } from '../transport/ui.js';
import type { LedgerEvent } from '../core/types.js';

const NOW = new Date(2026, 11, 17, 12, 0, 0); // local noon, stable across time zones for today's buckets
const nowMs = NOW.getTime();
const fresh = new Date(nowMs - 3600_000).toISOString(); // 11:00 local, today
const older = new Date(nowMs - 3 * 86400_000).toISOString(); // 3 days ago
const ancient = new Date(nowMs - 45 * 86400_000).toISOString(); // 45 days ago
const plus = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

function ev(kind: string, at: string, extra: Record<string, unknown>): LedgerEvent { return { kind, at, ...extra } as LedgerEvent; }
function rr(id: string, at: string, summary = 'request ' + id): LedgerEvent {
  return ev('request_received', at, { request: { id, source: 'test', summary, class: 'decide', priority: 2 } });
}
function alloc(id: string, at: string, revision: number, disposition: string, form: string, reason: string): LedgerEvent {
  return ev('allocation', at, { allocation: { requestIds: [id], disposition, release: 'wait', execution: 'n/a', form, priority: 2, visibility: disposition === 'accept' ? 'surfaced' : 'absorbed', mergedFrom: [], priorRefs: [], reason, revision, decidedAt: at, bucket: 'exception' } });
}
function preparedEvent(id: string, at: string, engine: 'template' | 'llm', kind = 'decision_brief'): LedgerEvent {
  return ev('prepared', at, { requestId: id, prepared: { requestId: id, kind, content: 'draft for ' + id + ' ' + engine, createdAt: at, engine } });
}
function span(requestId: string, at: string, extra: Record<string, unknown> = {}) {
  return { at, requestId, stage: 'judge' as const, engine: 'runtime' as const, provider: 'deepseek', modelId: 'deepseek-flash', classification: 'decide', form: 'now', latencyMs: 100, inputTokens: 10, outputTokens: 5, cost: 0.01, costKnown: true, cutHash: 'cut-' + requestId, ...extra };
}
function coverage(times: string[], spans: any[], usage: any[]) {
  const all = [...times, ...spans.map(s => s.at), ...usage.map(u => new Date(u.ts).toISOString())].sort();
  return {
    ledger: { lines: times.length, parsed: times.length, badLines: 0, firstAt: all[0] ?? null, lastAt: all[all.length - 1] ?? null },
    spans: { lines: spans.length, parsed: spans.length, badLines: 0, firstAt: spans[0]?.at ?? null, lastAt: spans[spans.length - 1]?.at ?? null },
    usage: { lines: usage.length, parsed: usage.length, badLines: 0, firstTs: usage[0]?.ts ?? null, lastTs: usage[usage.length - 1]?.ts ?? null },
    traces: { count: 0 }, firstRecordAt: all[0] ?? null, lastRecordAt: all[all.length - 1] ?? null,
  };
}

function fixture() {
  const events: LedgerEvent[] = [
    rr('r1', fresh), rr('r2', fresh), rr('r2', fresh), rr('r3', older), rr('r4', ancient),
    ev('judge', fresh, { requestId: 'r1', judged: { class: 'decide', priority: 2, v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, form: 'now', rationale: 'r1 rationale' } }),
    ev('judge', fresh, { requestId: 'r2', judged: { class: 'signal', priority: 1, v: { disagreement: .2, monitor: .5, option: .2, risk: .2 }, form: 'batch', rationale: 'r2 rationale' } }),
    ev('judge', older, { requestId: 'r3', judged: { class: 'decide', priority: 2, v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, form: 'now', rationale: 'r3 rationale' } }),
    alloc('r1', fresh, 1, 'accept', 'now', 'judge now'),
    alloc('r2', fresh, 1, 'absorb', 'defer', 'outcome absorbed'),
    alloc('r2', plus(fresh, 10_000), 2, 'accept', 'batch', 'judge batch'),
    alloc('r3', older, 1, 'accept', 'now', 'decide with priority>=2'),
    alloc('r4', ancient, 1, 'accept', 'batch', 'signal batched'),
    preparedEvent('r1', fresh, 'llm'),
    preparedEvent('r2', fresh, 'template'),
    preparedEvent('r2', plus(fresh, 5_000), 'llm'),
    preparedEvent('r3', older, 'template', 'digest_line'),
    ev('surfaced', plus(fresh, 20_000), { requestId: 'r2' }),
    ev('delivery', plus(fresh, 20_000), { requestId: 'r2', form: 'batch' }),
    ev('delivery_blocked', plus(fresh, 30_000), { requestId: 'r1', form: 'now', reason: 'deep budget exhausted', spend: { deepUsed: 4, glanceUsed: 0, interruptionsLastHour: 4 } }),
    ev('acted', plus(fresh, 40_000), { requestId: 'r2', form: 'batch' }),
    ev('defer', plus(fresh, 40_000), { requestId: 'r1', reason: 'later' }),
  ];
  const spans = [
    span('r1', plus(fresh, 1000), { latencyMs: 100 }),
    span('r2', plus(fresh, 2000), { latencyMs: 200, classification: 'signal', form: 'batch', cost: 0, costKnown: false, error: 'timeout 30s', errorKind: 'timeout', fallback: 'runtime-error', cutHash: 'cut-r2' }),
    span('r3', older, { engine: 'rule', provider: 'rule', modelId: 'rule', latencyMs: 0, cost: 0, cutHash: 'cut-r3' }),
    span('r4', ancient, { engine: 'rule', provider: 'rule', modelId: 'rule', latencyMs: 0, cost: 0, cutHash: 'cut-r4' }),
  ];
  const usage = [
    { ts: Date.parse(fresh), model: 'deepseek-flash', cost: 0.5, inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 4 },
    { ts: Date.parse(plus(fresh, 1000)), model: 'unpriced-model', cost: 2, inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
  ];
  return { events, spans, usage, coverage: coverage(events.map((e: any) => e.at), spans, usage) };
}

test('parseObsRange keeps valid ids and defaults invalid to today', () => {
  for (const id of ['today', '24h', '7d', '30d', 'all']) assert.equal(parseObsRange(id), id);
  assert.equal(parseObsRange('bogus'), 'today');
  assert.equal(parseObsRange(null), 'today');
});

test('observability range filtering, distinct counts and judge cost honesty', () => {
  const f = fixture();
  const today = buildObservabilityPayload({ ...f, range: 'today', now: NOW });
  assert.equal(today.overview.hasActivity, true);
  assert.equal(today.overview.received, 2, 'distinct requests today');
  assert.equal(today.overview.receivedEvents, 3, 'request_received rows today (duplicate id counted separately)');
  assert.equal(today.overview.judged, 2);
  assert.equal(today.overview.prepared, 2);
  assert.equal(today.overview.delivered, 1);
  assert.equal(today.judge.total, 2);
  assert.equal(today.judge.summary.errors, 1);
  assert.equal(today.judge.summary.fallback, 1);
  assert.equal(today.judge.summary.knownCost, 0.01, 'unknown cost is excluded from knownCost');
  assert.equal(today.judge.summary.unknownCost, 1);
  assert.equal(today.overview.judgeUnknownCost, 1);
  assert.equal(today.judge.buckets.reduce((n, b) => n + b.n, 0), 2);
  const hb = today.overview.buckets.find((b: any) => b.unknownCost === 1);
  assert.ok(hb, 'overview bucket carries unknown-cost count');
  assert.equal(hb.cost, 0.01, 'known cost only in the bucket that also has an unknown-priced span');
  const jb = today.judge.buckets.find((b: any) => b.n === 2);
  if (!jb) throw new Error('judge bucket missing');
  assert.equal(jb.unknownCost, 1, 'judge bucket carries unknown-cost count');
  assert.equal(jb.cost, 0.01);
  assert.equal(today.judge.summary.totalCost, 0.01, 'totalCost excludes unknown-priced calls');
  assert.deepEqual(today.judge.summary.costTrend, [0.01, null], 'unknown-priced span is null in costTrend, not 0');
  assert.equal(today.history.judgeSpans, 4);
  assert.equal(today.history.preparedEvents, 4);
  assert.equal(today.history.received, 4);

  const last7 = buildObservabilityPayload({ ...f, range: '7d', now: NOW });
  assert.equal(last7.overview.received, 3);
  assert.equal(last7.judge.total, 3);
  assert.equal(last7.judge.summary.knownCost, 0.01);
  const last30 = buildObservabilityPayload({ ...f, range: '30d', now: NOW });
  assert.equal(last30.overview.received, 3);
  const all = buildObservabilityPayload({ ...f, range: 'all', now: NOW });
  assert.equal(all.overview.received, 4);
  assert.equal(all.judge.total, 4);
  // the 45-day-old request is excluded from 30d but included in all
  assert.equal(all.overview.receivedEvents, 5, 'includes duplicate request_received rows');
  // usage stays total-only: unpriced model counted, not silently priced as $0
  assert.equal(all.overview.usage.records, 2);
  assert.equal(all.overview.usage.unpriced, 1);
  assert.equal(all.overview.usage.cost, 0.5);
});

test('observability routing uses the latest allocation revision and deduped reasons', () => {
  const f = fixture();
  const today = buildObservabilityPayload({ ...f, range: 'today', now: NOW });
  const r2 = today.requests.items.find((r: any) => r.id === 'r2');
  if (!r2 || !r2.allocation) throw new Error('r2 row/allocation missing');
  assert.ok(r2);
  assert.equal(r2.allocation.revision, 2);
  assert.equal(r2.allocation.disposition, 'accept');
  assert.equal(r2.mergedInto, null);
  assert.equal(today.routing.latest.requestId, 'r2');
  assert.equal(today.routing.latest.revision, 2);
  assert.equal(today.routing.latest.reasonLabel, '模型判断批量');
  assert.equal(today.routing.latest.reasonLabelEn, 'Model judged: batch');
  assert.equal(today.routing.reasonLabels['judge batch'].zh, '模型判断批量');
  assert.equal(today.routing.reasonLabels['judge batch'].en, 'Model judged: batch');
  assert.equal(r2.allocation.reasonLabel, '模型判断批量');
  assert.equal(r2.allocation.reasonLabelEn, 'Model judged: batch');
  assert.equal(today.routing.counters.revisedRequests, 1);
  assert.equal(today.routing.counters.allocationEvents, 3);
  assert.equal(today.routing.counters.deliveryBlocked, 1);
  assert.equal(today.routing.counters.judgeErrors, 1);
  const reasonMap = new Map(today.routing.reasons.map((r: any) => [r.key, r.count]));
  assert.equal(reasonMap.get('judge batch'), 1);
  assert.equal(reasonMap.get('judge now'), 1);
  assert.equal(reasonMap.get('outcome absorbed'), undefined, 'superseded revision does not count in reason distribution');
  assert.deepEqual(today.overview.dispositions.map((x: any) => [x.key, x.count]).sort(), [['accept', 2]]);
  assert.equal(today.requests.total, 2);
  assert.ok(today.requests.items.find((r: any) => r.id === 'r2'));
});

test('observability payload carries canonical labels for compound and parametric reasons', () => {
  const events: LedgerEvent[] = [
    rr('lab-1', fresh), alloc('lab-1', fresh, 1, 'accept', 'batch', 'judge batch | N:1 merge'),
    rr('lab-2', fresh), alloc('lab-2', fresh, 1, 'accept', 'now', 'policy P-ATTN-02 not confirmed: present for human'),
    rr('lab-3', fresh), alloc('lab-3', fresh, 1, 'accept', 'now', 'autonomy below bounded_act: present for human'),
  ];
  const payload = buildObservabilityPayload({ events, spans: [], usage: [], coverage: coverage(events.map(e => e.at), [], []), range: 'today', now: NOW });
  assert.deepEqual(payload.routing.reasonLabels['judge batch | N:1 merge'], { zh: '模型判断批量 · N:1 合并', en: 'Model judged: batch · N:1 merge' });
  assert.deepEqual(payload.routing.reasonLabels['policy P-ATTN-02 not confirmed: present for human'], { zh: '策略 P-ATTN-02 未在帧中确认，交你判断', en: 'Policy P-ATTN-02 not confirmed in Frame; presented to you' });
  assert.deepEqual(payload.routing.reasonLabels['autonomy below bounded_act: present for human'], { zh: '自主等级不足，未获授权「有界代行」，交你判断', en: 'Autonomy too low (Bounded act); presented to you' });
  const decision = payload.routing.decisions.find((d: any) => d.requestId === 'lab-1');
  assert.ok(decision);
  assert.equal(decision.reason, 'judge batch | N:1 merge', 'raw reason stays in the payload');
  assert.equal(decision.reasonLabel, '模型判断批量 · N:1 合并');
  assert.equal(decision.reasonLabelEn, 'Model judged: batch · N:1 merge');
  const row = payload.requests.items.find((r: any) => r.id === 'lab-2');
  assert.ok(row && row.allocation);
  assert.equal(row.allocation.reason, 'policy P-ATTN-02 not confirmed: present for human');
  assert.equal(row.allocation.reasonLabel, '策略 P-ATTN-02 未在帧中确认，交你判断');
  assert.equal(row.allocation.reasonLabelEn, 'Policy P-ATTN-02 not confirmed in Frame; presented to you');
});

test('prepare comes from ledger prepared events: latest per request plus all events, no invented latency/cost', () => {
  const f = fixture();
  const today = buildObservabilityPayload({ ...f, range: 'today', now: NOW });
  assert.equal(today.prepare.events, 3);
  assert.equal(today.prepare.requests, 2);
  assert.equal(today.prepare.items.length, 2);
  assert.equal(today.prepare.all.length, 3);
  const r2 = today.prepare.items.find((x: any) => x.requestId === 'r2');
  if (!r2) throw new Error('r2 prepared item missing');
  assert.equal(r2.engine, 'llm', 'latest prepared for r2 is llm');
  assert.equal(today.prepare.latestEngines.find((x: any) => x.key === 'llm')?.count, 2);
  assert.equal(today.prepare.eventEngines.find((x: any) => x.key === 'template')?.count, 1);
  assert.equal('latencyMs' in today.prepare.items[0], false, 'prepare latency is unmeasured in Phase A');
  assert.equal('cost' in today.prepare.items[0], false);
  assert.equal(today.prepare.source, 'ledger:prepared');
  const old = buildObservabilityPayload({ ...f, range: '24h', now: NOW });
  assert.equal(old.prepare.events, 3, 'r3 older is outside 24h');
  const ancientOnlySpan = buildObservabilityPayload({ ...f, spans: f.spans, usage: [], events: [], range: 'all', now: NOW });
  assert.equal(ancientOnlySpan.overview.hasActivity, true);
});

test('empty range is distinguishable from empty data and buckets mark unrecorded', () => {
  const f = fixture();
  const emptyRange = buildObservabilityPayload({ ...f, range: 'today', now: new Date(2026, 11, 20, 12, 0, 0) });
  assert.equal(emptyRange.overview.hasActivity, false);
  assert.equal(emptyRange.overview.received, 0);
  assert.equal(emptyRange.history.received, 4, 'history tells the UI data exists outside the selected range');
  assert.equal(emptyRange.history.judgeSpans, 4);
  const noData = buildObservabilityPayload({ events: [], spans: [], usage: [], coverage: { ledger: { lines: 0, parsed: 0, badLines: 0, firstAt: null, lastAt: null }, spans: { lines: 0, parsed: 0, badLines: 0, firstAt: null, lastAt: null }, usage: { lines: 0, parsed: 0, badLines: 0, firstTs: null, lastTs: null }, traces: { count: 0 }, firstRecordAt: null, lastRecordAt: null }, range: 'all', now: NOW });
  assert.equal(noData.overview.hasActivity, false);
  assert.equal(noData.overview.received, 0);
  const unrecorded = buildObservabilityPayload({ ...f, range: '30d', now: NOW });
  assert.ok(unrecorded.overview.buckets.some((b: any) => b.unrecorded), 'leading buckets before first record are marked unrecorded');
});

test('prepare payload caps all/items and reports truncation flags', () => {
  const f = fixture();
  const many: any[] = [];
  for (let i = 0; i < 250; i++) many.push(preparedEvent('bulk', new Date(NOW.getTime() - i * 1000).toISOString(), 'template'));
  const p = buildObservabilityPayload({ ...f, events: [...f.events, ...many], range: 'today', now: NOW });
  assert.equal(p.prepare.events, 253);
  assert.equal(p.prepare.all.length, 200, 'all events payload is capped');
  assert.equal(p.prepare.allLimited, true);
  assert.equal(p.prepare.items.length, 3);
  assert.equal(p.prepare.itemsLimited, false);
});

test('readJudgeSpanFile reports parsed/bad lines and summarize tracks unknown cost', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-obs-span-'));
  const prev = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    mkdirSync(join(dir, 'workspace', 'state'), { recursive: true });
    const p = join(dir, 'workspace', 'state', 'judge-spans.jsonl');
    writeFileSync(p, JSON.stringify(span('a', fresh)) + '\n{bad json\n' + JSON.stringify(span('b', fresh, { cost: 0, costKnown: false })) + '\n'
      + JSON.stringify({ at: fresh, requestId: 'missing-required-fields' }) + '\n'
      + JSON.stringify(span('c', fresh, { latencyMs: 'not-a-number' })) + '\n');
    const f = readJudgeSpanFile();
    assert.equal(f.lines, 5); assert.equal(f.spans.length, 2); assert.equal(f.badLines, 3, 'malformed JSON and missing/wrong-typed minimal fields count as badLines');
    const s = summarizeJudgeSpans(f.spans);
    assert.equal(s.total, 2); assert.equal(s.knownCost, 0.01); assert.equal(s.unknownCost, 1);
    assert.equal(s.totalCost, 0.01);
    assert.deepEqual(s.costTrend, [0.01, null]);
    const compact = summarizeJudgeSpans([f.spans[0]]);
    assert.equal(compact.knownCost, 0.01); assert.equal(compact.unknownCost, 0);
  } finally { if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev; }
});

test('safe trace reader returns metadata only by default and rejects path traversal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-obs-trace-'));
  const prev = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const tdir = join(dir, 'workspace', 'state', 'traces');
    mkdirSync(tdir, { recursive: true });
    const traceId = 'attention-judge-r1-2026-12-17T04-00-00-000Z';
    const events = [
      { type: 'trace_started', traceId, sessionId: 'attention-judge-r1', model: 'deepseek-flash', timestamp: '2026-12-17T04:00:00Z' },
      { type: 'step_started', step: 1, timestamp: '2026-12-17T04:00:00Z', context: { system: 'SECRET SYSTEM PROMPT', messages: [{ role: 'user', content: 'hello' }] } },
      { type: 'step_completed', step: 1, timestamp: '2026-12-17T04:00:01Z', durationMs: 120, output: { text: 'MODEL OUTPUT', messages: [{ content: [{ type: 'tool-call', toolName: 'frame_context' }] }] }, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 0 } },
      { type: 'trace_finished', timestamp: '2026-12-17T04:00:02Z', status: 'completed', durationMs: 200 },
    ];
    writeFileSync(join(tdir, traceId + '.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
    const meta = readObservabilityTrace(traceId);
    assert.equal(meta.ok, true);
    if (meta.ok) {
      assert.equal(meta.data.status, 'completed');
      assert.equal(meta.data.durationMs, 200);
      assert.equal(meta.data.stepCount, 1);
      assert.equal(meta.data.steps[0].tools[0], 'frame_context');
      assert.equal(meta.data.rawIncluded, false);
      assert.equal(JSON.stringify(meta.data).includes('SECRET SYSTEM PROMPT'), false, 'prompt not returned unless raw=1');
      assert.equal(meta.data.steps[0].raw, undefined);
    }
    const raw = readObservabilityTrace(traceId, { raw: true });
    assert.equal(raw.ok, true);
    if (raw.ok) {
      assert.equal(raw.data.rawIncluded, true);
      assert.equal(raw.data.steps[0].raw?.system, 'SECRET SYSTEM PROMPT');
      assert.equal(raw.data.steps[0].raw?.outputText, 'MODEL OUTPUT');
    }
    for (const bad of ['', '../ledger', '..\\x', 'a/b', 'a.b', 'x'.repeat(201), '...', '/etc/passwd', 'a\u0000b']) {
      const r = readObservabilityTrace(bad);
      assert.equal(r.ok, false, 'bad trace id rejected: ' + JSON.stringify(bad));
      if (!r.ok) assert.equal(r.status, 400);
    }
    const missing = readObservabilityTrace('does-not-exist');
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.status, 404);
  } finally { if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev; }
});

test('GET /api/observability is token-gated, read-only and range-aware; trace endpoint rejects traversal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-obs-api-'));
  const prev = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  mkdirSync(join(dir, 'frames'), { recursive: true });
  // startUiServer ensures a frame; use a workspace-local frame path to keep it self-contained
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const apiNow = Date.now();
  const apiFresh = new Date(apiNow - 60_000).toISOString();
  const apiOlder = new Date(apiNow - 40 * 86400_000).toISOString();
  for (let i = 0; i < 4; i++) ledger.append(rr('api' + i, i === 3 ? apiOlder : apiFresh));
  for (let i = 0; i < 4; i++) ledger.append(preparedEvent('api' + i, i === 3 ? apiOlder : apiFresh, 'template'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'obs-token' });
  try {
    const noAuth = await fetch(ui.url + 'api/observability?range=all');
    assert.equal(noAuth.status, 401);
    const before = readFileSync(ledger.filePath, 'utf8');
    const res = await fetch(ui.url + 'api/observability?range=all', { headers: { 'x-hozo-token': 'obs-token' } });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.range.id, 'all');
    assert.equal(body.overview.received, 4);
    assert.equal(body.prepare.events, 4);
    const d30 = await fetch(ui.url + 'api/observability?range=30d', { headers: { 'x-hozo-token': 'obs-token' } });
    assert.equal((await d30.json() as any).overview.received, 3, 'range query excludes the 40-day-old request');
    assert.equal(readFileSync(ledger.filePath, 'utf8'), before, 'GET does not write ledger');
    const bad = await fetch(ui.url + 'api/observability/trace?traceId=' + encodeURIComponent('../ledger'), { headers: { 'x-hozo-token': 'obs-token' } });
    assert.equal(bad.status, 400);
    const missing = await fetch(ui.url + 'api/observability/trace?traceId=missing', { headers: { 'x-hozo-token': 'obs-token' } });
    assert.equal(missing.status, 404);
  } finally {
    await ui.close();
    if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev;
  }
});

test('loadObservabilityPayload counts malformed ledger lines as bad and reads real files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-obs-load-'));
  const prev = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    ledger.append(rr('a', fresh));
    appendFileSync(ledger.filePath, '{broken\n');
    mkdirSync(join(dir, 'workspace', 'state', 'usage'), { recursive: true });
    writeFileSync(join(dir, 'workspace', 'state', 'usage', 'usage.jsonl'), JSON.stringify({ ts: NOW.getTime(), model: 'deepseek-flash', cost: 0.1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }) + '\n');
    const p = loadObservabilityPayload(ledger, 'all', NOW);
    assert.equal(p.coverage.ledger.badLines, 1);
    assert.equal(p.overview.received, 1);
    assert.equal(p.overview.usage.records, 1);
  } finally { if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev; }
});


test('observability exposes memory exposures, tool ops and optional file-memory status', () => {
  const f = fixture();
  const events: LedgerEvent[] = [
    ...f.events,
    ev('memory_exposure', fresh, { requestId: 'r1', stage: 'judge', memoryIds: ['file-memory:index', 'mem_a'] }),
    ev('memory_exposure', plus(fresh, 500), { requestId: 'r2', stage: 'prepare', memoryIds: ['mem_a', 'mem_b'] }),
    ev('memory_op', plus(fresh, 1000), { requestId: 'r1', stage: 'judge', op: 'save', ok: true, mutating: true, filename: 'feedback_x.md' }),
    ev('memory_op', plus(fresh, 2000), { requestId: 'r1', stage: 'judge', op: 'save', ok: false, mutating: true, code: 'budget_exhausted' }),
    ev('memory_op', plus(fresh, 3000), { requestId: 'r2', stage: 'prepare', op: 'read', ok: true, mutating: false, filename: 'feedback_x.md' }),
  ];
  const memoryFiles = { exists: true, indexBytes: 100, indexLines: 3, indexEntries: 2, topicFiles: 2, staleTopics: 1, limits: { indexBytes: 25600, indexLines: 200, topicFiles: 200, contentChars: 4000 }, injectedEntriesAt320: 2, injectedCharsAt320: 200, lintIssues: 1, lintByKind: { unindexed: 1 }, lintScope: 'metadata' as const };
  const payload = buildObservabilityPayload({ ...f, events, range: 'today', now: NOW, memoryFiles });
  assert.equal(payload.memory.exposures.total, 2);
  assert.deepEqual(payload.memory.exposures.byStage, { judge: 1, prepare: 1 });
  assert.equal(payload.memory.exposures.uniqueMemoryIds, 3);
  assert.equal(payload.memory.exposures.requests, 2);
  assert.equal(payload.memory.exposures.recent.length, 2);
  assert.deepEqual(payload.memory.exposures.recent[0].memoryIds, ['mem_a', 'mem_b'], 'recent exposures are newest first');
  assert.equal(payload.memory.ops.total, 3);
  assert.equal(payload.memory.ops.ok, 2);
  assert.equal(payload.memory.ops.failed, 1);
  assert.equal(payload.memory.ops.mutating, 2);
  assert.deepEqual(payload.memory.ops.byOp, { save: 2, read: 1 });
  assert.deepEqual(payload.memory.ops.failuresByCode, { budget_exhausted: 1 });
  assert.equal(payload.memory.ops.recent[0].op, 'read');
  assert.deepEqual(payload.memory.files, memoryFiles);
  const empty = buildObservabilityPayload({ ...fixture(), range: 'today', now: NOW });
  assert.equal(empty.memory.exposures.total, 0);
  assert.equal(empty.memory.ops.total, 0);
  assert.equal(empty.memory.files, null);
});
