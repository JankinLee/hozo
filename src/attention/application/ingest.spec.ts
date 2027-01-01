import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { ingestRequest } from './ingest.js';
import { frameReference } from './frame.js';
import { traceRequest } from '../core/trace.js';
import { surfacePayload } from '../transport/ui-read-model.js';
import { DSH_BURST_REASON, DSH_BURST_WINDOW_MS } from './merge.js';
import { normalizeDshApproval, normalizeDshEvent, normalizeDshQuestion } from '../adapters/integrations/dsh.js';
import type { AttentionRequest, Frame, LedgerEvent } from '../core/types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [],
  outOfScope: ['纯通知'], never: ['未 @ 我 的群消息'], notManaged: [],
  windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep' }], priorityRules: [], raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-04', 'P-ATTN-06'] }, autonomy: { level: 2 },
};

function req(partial: Partial<AttentionRequest>): AttentionRequest {
  return { id: 'r1', source: 'test', summary: 'x', class: 'decide', priority: 2, ...partial };
}

function fakeJudgeModel(payload: object) {
  return {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-judge', supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: 'text', text: JSON.stringify(payload) }], finishReason: 'stop',
      usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, warnings: [],
    }),
  } as any;
}

test('ingest appends request, allocation and prepared', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-ing-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const result = await ingestRequest(req({}), frame, ledger);
  assert.equal(result.kind, 'ingested');
  const kinds = ledger.all().map(e => e.kind);
  assert.deepEqual(kinds, ['request_received', 'allocation', 'distinction', 'prepared']);
  if (result.kind === 'ingested') {
    assert.equal(result.prepared?.kind, 'decision_brief');
    assert.ok(result.allocation.cutRef);
  }
  const distinction = ledger.all().find(e => e.kind === 'distinction');
  assert.ok(distinction && distinction.kind === 'distinction' && distinction.distinction.requestId === 'r1');
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});


test('ingest Judge and Prepare events record the FrameRef used for their context', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-ing-frameref-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const model = fakeJudgeModel({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.6, monitor: 0.2, option: 0.2, risk: 0.3 }, form: 'now', rationale: 'needs decision', intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'ok' } });
  const result = await ingestRequest(req({ id: 'frameref-ingest', summary: 'FrameRef 记入事件', class: 'decide', priority: 2 }), frame, ledger, { judge: true, model, modelId: 'fake-judge' });
  assert.equal(result.kind, 'ingested');
  const judgeEvent = ledger.all().find(e => e.kind === 'judge' && e.requestId === 'frameref-ingest') as any;
  const preparedEvent = ledger.all().find(e => e.kind === 'prepared' && e.requestId === 'frameref-ingest') as any;
  assert.ok(judgeEvent, 'judge event written');
  assert.ok(preparedEvent, 'prepared event written');
  assert.deepEqual(judgeEvent.frameRef, frameReference(frame));
  assert.deepEqual(preparedEvent.frameRef, frameReference(frame));
  assert.match(judgeEvent.frameRef.hash, /^[0-9a-f]{64}$/);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('same request id is idempotent', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-ing-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const first = await ingestRequest(req({}), frame, ledger);
  assert.equal(first.kind, 'ingested');
  const before = ledger.all().length;
  const second = await ingestRequest(req({}), frame, ledger);
  assert.equal(second.kind, 'merged');
  if (second.kind === 'merged') assert.equal(second.into, 'r1');
  assert.equal(ledger.all().length, before);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});
test('half-written request (request_received without allocation) is completed instead of treated as duplicate', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-ing-half-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const request = req({ id: 'half', summary: '只写了一半', class: 'decide', priority: 2 });
  ledger.append({ kind: 'request_received', at: '2026-12-17T10:00:00.000Z', request });
  const res = await ingestRequest(request, frame, ledger);
  assert.equal(res.kind, 'ingested');
  const allocations = ledger.all().filter(e => e.kind === 'allocation' && e.allocation.requestIds.includes('half'));
  assert.equal(allocations.length, 1, 'the missing allocation is completed once');
  const surface = surfacePayload(ledger, frame);
  assert.equal(surface.groups.find(g => g.id === 'needsRepair')?.items.some((i: any) => i.id === 'half') ?? false, false);
  const before = ledger.all().length;
  assert.equal((await ingestRequest(request, frame, ledger)).kind, 'merged');
  assert.equal(ledger.all().length, before);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('concurrent ingest of the same id judges once and writes one allocation', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-ing-race-'));
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    let calls = 0;
    const payload = { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.6, monitor: 0.2, option: 0.2, risk: 0.3 }, form: 'now', rationale: 'slow judge', intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'ok' } };
    const model = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'slow-judge', supportedUrls: {},
      doGenerate: async () => { calls++; await new Promise(r => setTimeout(r, 20)); return { content: [{ type: 'text', text: JSON.stringify(payload) }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, warnings: [] }; },
    } as any;
    const request = req({ id: 'race', summary: '同一个请求并发到达', class: 'decide', priority: 2 });
    const [a, b] = await Promise.all([
      ingestRequest(structuredClone(request), frame, ledger, { judge: true, model, modelId: 'slow-judge' }),
      ingestRequest(structuredClone(request), frame, ledger, { judge: true, model, modelId: 'slow-judge' }),
    ]);
    assert.equal(calls, 1, 'the judge model is called once');
    assert.equal(a.kind, 'ingested');
    assert.equal(a, b, 'both callers share the same ingest result');
    const events = ledger.all();
    assert.equal(events.filter(e => e.kind === 'request_received' && e.request.id === 'race').length, 1);
    assert.equal(events.filter(e => e.kind === 'judge' && e.requestId === 'race').length, 1);
    assert.equal(events.filter(e => e.kind === 'allocation' && e.allocation.requestIds.includes('race')).length, 1);
  } finally {
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('judge mode records a judge event when given a real model result', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-ing-'));
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    const model = fakeJudgeModel({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.6, monitor: 0.2, option: 0.2, risk: 0.3 }, form: 'now', rationale: 'needs decision', intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'ok' } });
    const result = await ingestRequest(req({ class: 'decide', priority: 2 }), frame, ledger, { judge: true, model, modelId: 'fake-judge' });
    assert.equal(result.kind, 'ingested');
    assert.ok(ledger.all().some(e => e.kind === 'judge'));
    assert.ok(ledger.all().some(e => e.kind === 'allocation'));
    assert.ok(ledger.all().some(e => e.kind === 'distinction'));
  } finally {
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('judge mode without a usable model fails closed instead of rule-judging', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-ing-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  await assert.rejects(() => ingestRequest(req({ class: 'decide', priority: 2 }), frame, ledger, { judge: true }), /judge model unavailable/);
  assert.equal(ledger.all().length, 0);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('duplicate request merges instead of allocating twice', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-ing-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const first = await ingestRequest(req({ id: 'r1', summary: 'CI 红', class: 'signal', priority: 1 }), frame, ledger);
  assert.equal(first.kind, 'ingested');
  const second = await ingestRequest(req({ id: 'r2', summary: 'ci 红', class: 'signal', priority: 1 }), frame, ledger);
  assert.equal(second.kind, 'merged');
  const allocations = ledger.all().filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation');
  assert.equal(allocations.length, 2);
  const latest = allocations[allocations.length - 1].allocation;
  assert.deepEqual(latest.requestIds, ['r1', 'r2']);
  assert.deepEqual(latest.mergedFrom, ['r2']);
  assert.ok(latest.cutRef);
  assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 1);
  assert.equal(ledger.all().filter(e => e.kind === 'prepared').length, 2);
  const prepared = ledger.all().filter((e): e is Extract<typeof e, { kind: 'prepared' }> => e.kind === 'prepared');
  assert.equal(prepared[prepared.length - 1].prepared.transform?.kind, 'merge');
  const mergedTrace = traceRequest(ledger.all(), 'r2').map(l => l.text).join('\n');
  assert.match(mergedTrace, /cut_R/);
  assert.match(mergedTrace, /cut_I/);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('merge requires the Frame-confirmed P-ATTN-04 policy', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-ing-nop4-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const noP4: Frame = { ...frame, raw: { ...frame.raw, policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-06'] } };
  await ingestRequest(req({ id: 'np1', summary: '同一 CI', class: 'signal', priority: 1 }), noP4, ledger);
  const second = await ingestRequest(req({ id: 'np2', summary: '同一 CI', class: 'signal', priority: 1 }), noP4, ledger);
  assert.equal(second.kind, 'ingested');
  assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 0);
  assert.equal(ledger.all().filter(e => e.kind === 'policy_hit' && e.policyId === 'P-ATTN-04').length, 0);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});
test('outOfScope boundary is not overridden and escape cues persist for audit only', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-ing-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const out = await ingestRequest(req({ id: 'oo1', summary: '请帮我截图这个纯通知', class: 'signal', priority: 2 }), frame, ledger);
  assert.equal(out.kind, 'ingested');
  if (out.kind === 'ingested') {
    assert.equal(out.allocation.disposition, 'accept');
    assert.equal(out.allocation.visibility, 'absorbed');
    assert.equal(out.allocation.execution, 'n/a');
    assert.equal(out.allocation.autonomy?.capability, 'self_heal');
    assert.equal(out.allocation.autonomy?.allowed, true);
  }
  const task = await ingestRequest(req({ id: 't1', summary: '帮我截图 Langfuse 页面', class: 'signal', priority: 2, kind: 'task' }), frame, ledger);
  assert.equal(task.kind, 'ingested');
  if (task.kind === 'ingested') {
    assert.equal(task.allocation.execution, 'n/a', 'escape cues are audit-only; they do not create delegate execution');
    assert.equal(task.allocation.disposition, 'accept');
  }
  const escaped = ledger.all().find((e): e is Extract<typeof e, { kind: 'escapes' }> => e.kind === 'escapes' && e.requestId === 't1');
  assert.ok(escaped?.hits.some(h => h.type === 'task'));
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

// Representative ledger shape: C:/Users/example/.hozo/attention/ledger.jsonl with request_received rows.
// One DSH session (fa4e740c-...) emitted three outcome turn_end requests in 2m15s while a single audit
// evolved FALSIFIED -> FALSIFIED (revised) -> VERIFIED. Old behavior surfaced three separate cards.
const BURST_REQUESTS: AttentionRequest[] = [
  {
    "id": "dsh:fa4e740c-4ad9-4527-b01e-d5034d8a72eb:turn_end:1",
    "source": "dsh",
    "summary": "AUDIT_RESULT: FALSIFIED\nEVIDENCE: 1) wiki/concepts/formal-verification-tla.md:4 maturity Seed、:6 created 2026-12-17、:20/29/58/66/73 五节齐全，且 git status 为未跟踪新文件；2) wiki/reflections/verifier-validity.md:2 为 reflection、:4-6 status Exploring / maturity Seed / created 2026-12-17、:27-29 仅 1 条待探索问题；3) Raw/sources/为什么我觉得现在 AI 写服务端比人靠谱？.md:1-4 存在且标题匹配、:101 为尾行；4) wiki/BACKLOG.md:51 为 observe 区、:131 为 O127 且停",
    "class": "outcome",
    "priority": 1,
    "kind": "status",
    "receivedAt": "2026-12-17T10:48:34.137Z",
    "evidenceRefs": [
      "dsh:fa4e740c-4ad9-4527-b01e-d5034d8a72eb:1"
    ],
    "provenance": "agent_output"
  },
  {
    "id": "dsh:fa4e740c-4ad9-4527-b01e-d5034d8a72eb:turn_end:2",
    "source": "dsh",
    "summary": "AUDIT_RESULT: FALSIFIED\nEVIDENCE: 修正项复核：wiki/reflections/index.md:165 已改为休眠型4、:166已关闭61（52✅+8[x]+1 Closed）、:168 Exploring 5并列出5篇、:171 Integrated 3且:195注明concept不计、:172 5:12，:198已补retrospective-validation-lost-function摘要行；独立逐篇枚举20篇reflection得Exploring 5（core-insight:15、system-prompt见index:192、memory-system:4、retrospective:14、verifier:4）、Converging 3、Partially-Integrated 6、Integrated 3、Closed 1、Rest",
    "class": "outcome",
    "priority": 1,
    "kind": "status",
    "receivedAt": "2026-12-17T10:50:23.203Z",
    "evidenceRefs": [
      "dsh:fa4e740c-4ad9-4527-b01e-d5034d8a72eb:2"
    ],
    "provenance": "agent_output"
  },
  {
    "id": "dsh:fa4e740c-4ad9-4527-b01e-d5034d8a72eb:turn_end:3",
    "source": "dsh",
    "summary": "AUDIT_RESULT: VERIFIED\nEVIDENCE: 独立枚举18?→ corrected: reflections目录20篇（不含index）的生命周期状态为Exploring 5、Converging 3、Partially-Integrated 6、Integrated 3、Closed 1、Restructured 1、RETIRED 1，合计20；5:12＝Exploring 5∶（Converging 3＋Partially-Integrated 6＋Integrated 3）。问题行独立枚举72条＝active open 7（wiki/reflections/index.md:17,18,44,45,83,111,138；6原有＋1新增）＋休眠4（:42,43,112,122）＋已关闭61（52✅＋8[x]＋1 Closed）。跨文件一致：wiki/reflect",
    "class": "outcome",
    "priority": 1,
    "kind": "status",
    "receivedAt": "2026-12-17T10:50:48.776Z",
    "evidenceRefs": [
      "dsh:fa4e740c-4ad9-4527-b01e-d5034d8a72eb:3"
    ],
    "provenance": "agent_output"
  }
];

function dshTurn(session: string, turn: number, at: string, text: string, reason = 'completed'): AttentionRequest {
  const r = normalizeDshEvent({ kind: 'turn_end', session_id: session, turn, reason: { kind: reason }, text });
  if (!r) throw new Error('normalizeDshEvent returned null');
  r.receivedAt = at;
  return r;
}

test('replays the real DSH burst ledger shape (fa4e... turn_end 1/2/3): one visible item, latest summary, full evidence', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-burst-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const [t1, t2, t3] = structuredClone(BURST_REQUESTS);
  const first = await ingestRequest(t1, frame, ledger);
  assert.equal(first.kind, 'ingested');
  const second = await ingestRequest(t2, frame, ledger);
  assert.equal(second.kind, 'merged');
  if (second.kind === 'merged') assert.equal(second.into, t1.id);
  const third = await ingestRequest(t3, frame, ledger);
  assert.equal(third.kind, 'merged');
  if (third.kind === 'merged') assert.equal(third.into, t1.id);

  const all = ledger.all();
  const received = all.filter((e): e is Extract<typeof e, { kind: 'request_received' }> => e.kind === 'request_received');
  // Every raw turn remains in the ledger (no data silently lost).
  for (const raw of BURST_REQUESTS) {
    assert.ok(received.some(e => e.request.id === raw.id && e.request.summary === raw.summary), 'raw turn preserved: ' + raw.id);
  }
  // Append-only anchor snapshot: latest summary wins and evidence is the union (newest first).
  const anchorSnapshots = received.filter(e => e.request.id === t1.id);
  assert.equal(anchorSnapshots.length, 3);
  const anchor = anchorSnapshots[anchorSnapshots.length - 1].request;
  assert.equal(anchor.summary, t3.summary);
  assert.deepEqual(anchor.evidenceRefs, [
    'dsh:fa4e740c-4ad9-4527-b01e-d5034d8a72eb:3',
    'dsh:fa4e740c-4ad9-4527-b01e-d5034d8a72eb:2',
    'dsh:fa4e740c-4ad9-4527-b01e-d5034d8a72eb:1',
  ]);

  const allocations = all.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation');
  assert.equal(allocations.filter(a => a.allocation.requestIds[0] === t2.id || a.allocation.requestIds[0] === t3.id).length, 0, 'folded turns never become their own allocation head');
  const latest = allocations[allocations.length - 1].allocation;
  assert.deepEqual(latest.requestIds, [t1.id, t2.id, t3.id]);
  assert.deepEqual(latest.mergedFrom, [t2.id, t3.id]);
  assert.ok(latest.reason.includes(DSH_BURST_REASON));
  const merges = all.filter((e): e is Extract<typeof e, { kind: 'merge' }> => e.kind === 'merge');
  assert.equal(merges.length, 2);
  assert.deepEqual(merges.map(m => m.into), [t1.id, t1.id]);
  assert.deepEqual(merges[1].requestIds, [t1.id, t2.id, t3.id]);
  assert.equal(all.filter(e => e.kind === 'policy_hit' && e.policyId === 'P-ATTN-04').length, 2);

  // The one surface card shows the latest state and its re-prepared brief follows it.
  const surface = surfacePayload(ledger, frame, new Date(2026, 11, 17, 10, 0));
  const items = surface.groups.flatMap((g: any) => g.items);
  assert.equal(items.length, 1, 'three turn_end events must become one visible request');
  assert.equal(items[0].id, t1.id);
  assert.equal(items[0].summary, t3.summary);
  assert.notEqual(items[0].bucket, 'needsRepair');
  assert.deepEqual(items[0].request.evidenceRefs, anchor.evidenceRefs);
  assert.match(items[0].prepared.content, /AUDIT_RESULT: VERIFIED/);

  // Audit: both folded turns trace through the merge into the anchor.
  assert.match(traceRequest(all, t2.id).map(l => l.text).join('\n'), /merged .* → /);
  assert.ok(traceRequest(all, t3.id).map(l => l.text).join('\n').includes('merged'));
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('DSH turn_end long text keeps the 400-char summary preview and stores complete evidenceText in the ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-evidence-ledger-'));
  try {
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const text = 'result head ' + 'A'.repeat(450) + ' EVIDENCE_BEYOND_400 ' + 'Z'.repeat(200);
  const request = dshTurn('session-evidence', 1, '2026-12-17T10:00:00.000Z', text);
  assert.equal(request.summary.length, 400);
  assert.equal(request.evidenceText, text);
  const result = await ingestRequest(request, frame, ledger);
  assert.equal(result.kind, 'ingested');
  const received = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received');
  const stored = received[received.length - 1].request;
  assert.equal(stored.summary, text.slice(0, 400), 'summary remains a short display preview');
  assert.equal(stored.evidenceText, text, 'the full source text is persisted in request_received');
  assert.ok(stored.evidenceText!.includes('EVIDENCE_BEYOND_400'));
  const snapshot = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === request.id)[0];
  assert.equal(snapshot.request.evidenceText, text, 'the original raw snapshot also keeps the full text');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH burst merge carries every member full evidence into the amended anchor snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-burst-evidence-'));
  try {
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const firstText = 'first turn ' + 'F'.repeat(450) + ' FIRST_EVIDENCE_TAIL';
  const secondText = 'second turn asks owner';
  const thirdText = 'third turn ' + 'T'.repeat(450) + ' THIRD_EVIDENCE_TAIL';
  const t1 = dshTurn('session-evidence-burst', 1, '2026-12-17T10:00:00.000Z', firstText);
  const t2 = dshTurn('session-evidence-burst', 2, '2026-12-17T10:00:20.000Z', secondText);
  const t3 = dshTurn('session-evidence-burst', 3, '2026-12-17T10:00:40.000Z', thirdText);
  assert.equal(t1.evidenceText, firstText);
  assert.equal(t2.evidenceText, undefined, 'a short turn summary already is its full text');
  assert.equal(t3.evidenceText, thirdText);
  assert.equal((await ingestRequest(t1, frame, ledger)).kind, 'ingested');
  assert.equal((await ingestRequest(t2, frame, ledger)).kind, 'merged');
  const anchorSnapshot = (): AttentionRequest => {
    const snapshots = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === t1.id);
    return snapshots[snapshots.length - 1].request;
  };
  let anchor = anchorSnapshot();
  assert.equal(anchor.summary, t2.summary, 'summary stays the latest display preview');
  assert.match(anchor.evidenceText ?? '', /FIRST_EVIDENCE_TAIL/, 'anchor full evidence survives a short latest turn');
  assert.match(anchor.evidenceText ?? '', /second turn asks owner/, 'the merged short turn is kept with the unit');
  assert.match(anchor.evidenceText ?? '', /\[DSH turn 1\]/);
  assert.match(anchor.evidenceText ?? '', /\[DSH turn 2\]/);
  assert.equal((await ingestRequest(t3, frame, ledger)).kind, 'merged');
  anchor = anchorSnapshot();
  assert.match(anchor.evidenceText ?? '', /FIRST_EVIDENCE_TAIL/, 'earlier evidence survives a later burst');
  assert.match(anchor.evidenceText ?? '', /THIRD_EVIDENCE_TAIL/);
  assert.match(anchor.evidenceText ?? '', /\[DSH turn 3\]/);
  const raw = (id: string): AttentionRequest => ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === id)!.request;
  assert.equal(raw(t1.id).evidenceText, firstText, 'raw turn 1 snapshot remains append-only with its full evidence');
  assert.equal(raw(t3.id).evidenceText, thirdText, 'raw turn 3 snapshot keeps its full evidence');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('N:1 duplicate merge keeps both members complete evidenceText on the anchor snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-duplicate-evidence-'));
  try {
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const first = req({ id: 'dup-a', summary: '同一信号', class: 'signal', priority: 1, evidenceText: 'A'.repeat(500) + ' DUP_A_TAIL' });
  const second = req({ id: 'dup-b', summary: '同一信号', class: 'signal', priority: 1, evidenceText: 'B'.repeat(500) + ' DUP_B_TAIL' });
  assert.equal((await ingestRequest(first, frame, ledger)).kind, 'ingested');
  assert.equal((await ingestRequest(second, frame, ledger)).kind, 'merged');
  const snapshots = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === 'dup-a');
  const anchor = snapshots[snapshots.length - 1].request;
  assert.match(anchor.evidenceText ?? '', /DUP_A_TAIL/);
  assert.match(anchor.evidenceText ?? '', /DUP_B_TAIL/);
  assert.equal(anchor.summary, '同一信号');
  const incoming = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === 'dup-b')!.request;
  assert.equal(incoming.evidenceText, second.evidenceText, 'the incoming raw snapshot still keeps its own evidence');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH burst coalescing requires the Frame-confirmed P-ATTN-04 merge policy', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-burst-nop4-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const noP4: Frame = { ...frame, raw: { ...frame.raw, policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-06'] } };
  const [t1, t2] = structuredClone(BURST_REQUESTS);
  assert.equal((await ingestRequest(t1, noP4, ledger)).kind, 'ingested');
  assert.equal((await ingestRequest(t2, noP4, ledger)).kind, 'ingested');
  assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 0);
  assert.equal(ledger.all().filter(e => e.kind === 'policy_hit' && e.policyId === 'P-ATTN-04').length, 0);
  const heads = ledger.all()
    .filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation')
    .map(e => e.allocation.requestIds[0]);
  assert.deepEqual([...new Set(heads)].sort(), [t1.id, t2.id].sort());
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('DSH approvals/questions are never merged into a burst and break the chain', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-burst-approval-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const session = 'session-approval';
  assert.equal((await ingestRequest(dshTurn(session, 1, '2026-12-17T10:00:00.000Z', 'first outcome'), frame, ledger)).kind, 'ingested');
  const approval = normalizeDshApproval({ kind: 'approval_request', request_id: 'ap-1', session_id: session, tool_name: 'bash', reason: 'run tests' });
  assert.ok(approval && approval.noMerge === true);
  approval.receivedAt = '2026-12-17T10:00:20.000Z';
  assert.equal((await ingestRequest(approval, frame, ledger)).kind, 'ingested');
  const question = normalizeDshQuestion({ kind: 'question_request', request_id: 'q-1', session_id: session, questions: [{ id: 'pick', question: '选哪个？' }] });
  assert.ok(question && question.noMerge === true);
  question.receivedAt = '2026-12-17T10:00:40.000Z';
  assert.equal((await ingestRequest(question, frame, ledger)).kind, 'ingested');
  const after = dshTurn(session, 2, '2026-12-17T10:01:00.000Z', 'outcome after approval/question');
  assert.equal((await ingestRequest(after, frame, ledger)).kind, 'ingested', 'an approval/question in between breaks the outcome burst chain');
  assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 0);
  const receivedIds = ledger.all().filter(e => e.kind === 'request_received').map(e => e.request.id);
  assert.ok(receivedIds.includes(approval.id));
  assert.ok(receivedIds.includes(question.id));
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('a blocked turn_end breaks the DSH burst chain', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-burst-blocked-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const session = 'session-blocked';
  assert.equal((await ingestRequest(dshTurn(session, 1, '2026-12-17T10:00:00.000Z', 'first outcome'), frame, ledger)).kind, 'ingested');
  const blocked = dshTurn(session, 2, '2026-12-17T10:00:30.000Z', 'need input', 'blocked');
  assert.equal(blocked.class, 'decide');
  assert.equal((await ingestRequest(blocked, frame, ledger)).kind, 'ingested');
  const after = dshTurn(session, 3, '2026-12-17T10:01:00.000Z', 'outcome after block');
  assert.equal((await ingestRequest(after, frame, ledger)).kind, 'ingested');
  assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 0);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('a user ignore retires the DSH burst; a later turn_end starts a new request', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-burst-ignore-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const [t1, t2] = structuredClone(BURST_REQUESTS);
  assert.equal((await ingestRequest(t1, frame, ledger)).kind, 'ingested');
  ledger.append({ kind: 'ignore', at: '2026-12-17T10:49:00.000Z', requestId: t1.id });
  assert.equal((await ingestRequest(t2, frame, ledger)).kind, 'ingested');
  assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 0);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('DSH burst window is anchored at the first turn and scoped to the session', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-burst-window-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const t1 = dshTurn('session-window', 1, '2026-12-17T10:00:00.000Z', 'first');
  assert.equal((await ingestRequest(t1, frame, ledger)).kind, 'ingested');
  const other = dshTurn('session-other', 1, '2026-12-17T10:00:30.000Z', 'other session');
  assert.equal((await ingestRequest(other, frame, ledger)).kind, 'ingested');
  const inWindow = dshTurn('session-window', 2, new Date(Date.parse(t1.receivedAt!) + DSH_BURST_WINDOW_MS - 1000).toISOString(), 'within window');
  const merged = await ingestRequest(inWindow, frame, ledger);
  assert.equal(merged.kind, 'merged');
  if (merged.kind === 'merged') assert.equal(merged.into, t1.id);
  const late = dshTurn('session-window', 3, new Date(Date.parse(t1.receivedAt!) + DSH_BURST_WINDOW_MS + 1).toISOString(), 'too late');
  assert.equal((await ingestRequest(late, frame, ledger)).kind, 'ingested');
  assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 1);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('window-arrival presentation does not retire the DSH burst', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-burst-presented-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const [t1, t2] = structuredClone(BURST_REQUESTS);
  assert.equal((await ingestRequest(t1, frame, ledger)).kind, 'ingested');
  ledger.append({ kind: 'delivery', at: '2026-12-17T10:48:40.000Z', requestId: t1.id, form: 'now', windowArrival: true });
  ledger.append({ kind: 'surfaced', at: '2026-12-17T10:48:40.000Z', requestId: t1.id });
  assert.equal((await ingestRequest(t2, frame, ledger)).kind, 'merged');
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});


test('after ignore, a same-summary turn_end is not merged into the closed anchor', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-burst-closed-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const t1 = dshTurn('session-closed', 1, '2026-12-17T10:00:00.000Z', '同一个结果汇报');
  assert.equal((await ingestRequest(t1, frame, ledger)).kind, 'ingested');
  ledger.append({ kind: 'ignore', at: '2026-12-17T10:00:30.000Z', requestId: t1.id });
  const t2 = dshTurn('session-closed', 2, '2026-12-17T10:01:00.000Z', '同一个结果汇报');
  const res = await ingestRequest(t2, frame, ledger);
  assert.equal(res.kind, 'ingested', 'closed anchor must not absorb the new same-summary turn via findDuplicate');
  assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 0);
  const heads = ledger.all()
    .filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation')
    .map(e => e.allocation.requestIds[0]);
  assert.ok(heads.includes(t1.id));
  assert.ok(heads.includes(t2.id));
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('DSH burst does not extend never/outOfScope anchors; new content is re-evaluated on its own', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-burst-oos-'));
  const tmpDir1 = mkdtempSync(join(tmpdir(), 'hozo-burst-never-'));
  const tmpDir2 = mkdtempSync(join(tmpdir(), 'hozo-burst-oos-accept-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const t1 = dshTurn('session-oos', 1, '2026-12-17T10:00:00.000Z', '纯通知：只是告知一下');
  const first = await ingestRequest(t1, frame, ledger);
  assert.equal(first.kind, 'ingested');
  if (first.kind === 'ingested') assert.equal(first.allocation.reason, 'matches outOfScope');
  const t2 = dshTurn('session-oos', 2, '2026-12-17T10:01:00.000Z', 'AUDIT_RESULT: VERIFIED 需要看的事');
  assert.equal((await ingestRequest(t2, frame, ledger)).kind, 'ingested');
  assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 0);

  const neverLedger = new Ledger(join(tmpDir1, 'l.jsonl'));
  const n1 = dshTurn('session-never', 1, '2026-12-17T10:00:00.000Z', '未 @ 我 的群消息 汇总');
  const nf = await ingestRequest(n1, frame, neverLedger);
  assert.equal(nf.kind, 'ingested');
  if (nf.kind === 'ingested') assert.equal(nf.allocation.disposition, 'reject');
  const n2 = dshTurn('session-never', 2, '2026-12-17T10:01:00.000Z', 'AUDIT_RESULT: VERIFIED 后续');
  assert.equal((await ingestRequest(n2, frame, neverLedger)).kind, 'ingested');
  assert.equal(neverLedger.all().filter(e => e.kind === 'merge').length, 0);

  // outOfScope anchor that is still accept (policy gate denied self_heal) is also not extended: the frame
  // boundary is checked against the current anchor snapshot, so new non-outOfScope content is re-decided.
  const noP2: Frame = { ...frame, raw: { ...frame.raw, policies: ['P-ATTN-03', 'P-ATTN-04', 'P-ATTN-06'] } };
  const gateLedger = new Ledger(join(tmpDir2, 'l.jsonl'));
  const g1 = dshTurn('session-oos2', 1, '2026-12-17T10:00:00.000Z', '纯通知：只是告知一下');
  const gf = await ingestRequest(g1, noP2, gateLedger);
  assert.equal(gf.kind, 'ingested');
  if (gf.kind === 'ingested') assert.equal(gf.allocation.disposition, 'accept');
  const g2 = dshTurn('session-oos2', 2, '2026-12-17T10:01:00.000Z', 'AUDIT_RESULT: VERIFIED 需要看的事');
  assert.equal((await ingestRequest(g2, noP2, gateLedger)).kind, 'ingested');
  assert.equal(gateLedger.all().filter(e => e.kind === 'merge').length, 0);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
    rmSync(tmpDir1, { recursive: true, force: true });
    rmSync(tmpDir2, { recursive: true, force: true });
  }
});

test('DSH turn_end without a session_id (unknown fallback) never coalesces', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-burst-nosession-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const a = normalizeDshEvent({ kind: 'turn_end', turn: 1, reason: { kind: 'completed' }, text: 'first no session' });
  const b = normalizeDshEvent({ kind: 'turn_end', turn: 2, reason: { kind: 'completed' }, text: 'second no session' });
  assert.ok(a && b);
  a.receivedAt = '2026-12-17T10:00:00.000Z';
  b.receivedAt = '2026-12-17T10:00:40.000Z';
  assert.equal(a.id, 'dsh:unknown:turn_end:1');
  assert.equal((await ingestRequest(a, frame, ledger)).kind, 'ingested');
  assert.equal((await ingestRequest(b, frame, ledger)).kind, 'ingested');
  assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 0);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('burst merge preserves the anchor judge snapshot and basis on the coalesced distinction', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-burst-judgebasis-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const [t1, t2] = structuredClone(BURST_REQUESTS);
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    const model = fakeJudgeModel({ class: 'outcome', priority: 1, kind: 'status', intent: 'outcome_report', v: { disagreement: 0.2, monitor: 0.5, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'audit result' });
    assert.equal((await ingestRequest(t1, frame, ledger, { judge: true, model, modelId: 'fake-judge' })).kind, 'ingested');
  } finally {
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
  }
  const before = ledger.all();
  const judgeEvent = before.filter((e): e is Extract<typeof e, { kind: 'judge' }> => e.kind === 'judge').at(-1);
  assert.ok(judgeEvent);
  const prevDist = before.filter((e): e is Extract<typeof e, { kind: 'distinction' }> => e.kind === 'distinction' && e.distinction.requestId === t1.id).at(-1);
  assert.ok(prevDist);
  assert.equal((await ingestRequest(t2, frame, ledger)).kind, 'merged');
  const after = ledger.all();
  const latestDist = after.filter((e): e is Extract<typeof e, { kind: 'distinction' }> => e.kind === 'distinction' && e.distinction.requestId === t1.id).at(-1);
  assert.ok(latestDist);
  assert.deepEqual(latestDist.distinction.judge, judgeEvent.judged);
  assert.equal(latestDist.distinction.basis, prevDist.distinction.basis);
  const latestAlloc = after.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(t1.id)).at(-1);
  assert.ok(latestAlloc);
  assert.deepEqual(latestAlloc.allocation.v, judgeEvent.judged.v);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});


test('a new turn matching never/outOfScope is not swallowed by an earlier acceptable anchor', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-burst-inbound-oos-'));
  try {
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const t1 = dshTurn('session-inbound', 1, '2026-12-17T10:00:00.000Z', 'AUDIT_RESULT: VERIFIED first');
  assert.equal((await ingestRequest(t1, frame, ledger)).kind, 'ingested');
  const t2 = dshTurn('session-inbound', 2, '2026-12-17T10:01:00.000Z', '纯通知：这条其实在排除范围里');
  const second = await ingestRequest(t2, frame, ledger);
  assert.equal(second.kind, 'ingested', 'boundary-matching new content gets its own decision, not the anchor disposition');
  if (second.kind === 'ingested') assert.equal(second.allocation.reason, 'matches outOfScope');
  assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 0);
  const n1 = dshTurn('session-inbound2', 1, '2026-12-17T10:00:00.000Z', 'AUDIT_RESULT: first');
  assert.equal((await ingestRequest(n1, frame, ledger)).kind, 'ingested');
  const n2 = dshTurn('session-inbound2', 2, '2026-12-17T10:01:00.000Z', '未 @ 我 的群消息：新内容');
  const neverRes = await ingestRequest(n2, frame, ledger);
  assert.equal(neverRes.kind, 'ingested');
  if (neverRes.kind === 'ingested') assert.equal(neverRes.allocation.disposition, 'reject');
  assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 0);
  } finally {
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('judge semantic never/outOfScope boundaries drive allocation without literal summary matches', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-ing-boundary-'));
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    const v = { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 };
    const neverModel = fakeJudgeModel({ class: 'signal', priority: 1, kind: 'task', intent: 'status_sync', v, form: 'now', rationale: 'never boundary', boundary: 'never', boundaryItem: '情绪营销大于干货的技术推文' });
    const never = await ingestRequest(req({ id: 'sem-never', summary: '震惊！必看！彻底改变世界', class: 'signal', priority: 1 }), frame, ledger, { judge: true, model: neverModel, modelId: 'fake' });
    assert.equal(never.kind, 'ingested');
    if (never.kind === 'ingested') {
      assert.equal(never.allocation.disposition, 'reject');
      assert.equal(never.allocation.visibility, 'absorbed');
      assert.equal(never.allocation.reason, 'matches never (human boundary)');
    }
    const outModel = fakeJudgeModel({ class: 'signal', priority: 1, kind: 'task', intent: 'status_sync', v, form: 'now', rationale: 'out of scope boundary', boundary: 'outOfScope', boundaryItem: '纯通知' });
    const out = await ingestRequest(req({ id: 'sem-out', summary: '部署完成，仅同步一下', class: 'signal', priority: 1 }), frame, ledger, { judge: true, model: outModel, modelId: 'fake' });
    assert.equal(out.kind, 'ingested');
    if (out.kind === 'ingested') {
      assert.equal(out.allocation.disposition, 'accept');
      assert.equal(out.allocation.visibility, 'absorbed');
      assert.equal(out.allocation.reason, 'matches outOfScope');
      assert.equal(out.allocation.autonomy?.capability, 'self_heal');
      assert.equal(out.allocation.autonomy?.allowed, true);
    }
  } finally {
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});

test('judge notManaged before ingestion writes no request record at all', async () => {
  const tmpDir0 = mkdtempSync(join(tmpdir(), 'hozo-ing-not-managed-'));
  const ledger = new Ledger(join(tmpDir0, 'l.jsonl'));
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    const boundaryFrame: Frame = { ...frame, notManaged: ['家人 / 朋友私聊'] };
    const v = { disagreement: 0.1, monitor: 0.2, option: 0.1, risk: 0.1 };
    const model = fakeJudgeModel({ class: 'signal', priority: 1, kind: 'task', intent: 'status_sync', v, form: 'defer', rationale: 'private chat', boundary: 'notManaged', boundaryItem: '家人 / 朋友私聊' });
    const result = await ingestRequest(req({ id: 'private-1', summary: '妈妈问你周末回家吗' }), boundaryFrame, ledger, { judge: true, model, modelId: 'fake' });
    assert.equal(result.kind, 'not_managed');
    if (result.kind === 'not_managed') assert.equal(result.boundaryItem, '家人 / 朋友私聊');
    assert.equal(ledger.all().length, 0, 'no request_received, allocation or other ledger event for a pre-ingest notManaged judgment');
  } finally {
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
    rmSync(tmpDir0, { recursive: true, force: true });
  }
});