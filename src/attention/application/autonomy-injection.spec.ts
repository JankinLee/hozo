import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { judgeRequest } from './judge.js';
import { prepareWithModel } from './prepare.js';
import { deriveMemories } from './autonomy-memory.js';
import { attentionMemoryStore } from './file-memory.js';
import type { AttentionRequest, Frame, LedgerEvent } from '../core/types.js';

const frame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep' }], priorityRules: [], raw: {} };

function req(id: string): AttentionRequest {
  return { id, source: 'claude', summary: '同类请求 ' + id, class: 'signal', priority: 1, kind: 'task' };
}
function positiveEvents(now: Date): LedgerEvent[] {
  const events: LedgerEvent[] = [];
  for (const id of ['r1', 'r2']) {
    const at = new Date(now.getTime() - 3600_000).toISOString();
    const r = req(id);
    events.push({ kind: 'request_received', at, request: r });
    events.push({ kind: 'allocation', at, allocation: { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: at } });
    events.push({ kind: 'ignore', at, requestId: id });
  }
  return events;
}

test('judgeRequest injects the memory block from the explicit ledger and records exposure there (not the ambient ledger)', async () => {
  const savedDir = process.env.HOZO_ATTENTION_DIR;
  const savedRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  const ambientDir = mkdtempSync(join(tmpdir(), 'hozo-n3-ambient-'));
  const otherDir = mkdtempSync(join(tmpdir(), 'hozo-n3-explicit-'));
  process.env.HOZO_ATTENTION_DIR = ambientDir;
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    const ledger = new Ledger(join(otherDir, 'l.jsonl'));
    const now = new Date();
    for (const e of positiveEvents(now)) ledger.append(e);
    const memories = deriveMemories(ledger.all(), now);
    const later = memories.find(m => m.topic === 'timing' && m.claim.topic === 'timing' && m.claim.direction === 'later');
    assert.ok(later);
    let captured = '';
    const fakeModel = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake-direct', supportedUrls: {},
      doGenerate: async (options: any) => {
        captured = JSON.stringify(options.prompt ?? options);
        return { content: [{ type: 'text', text: JSON.stringify({ class: 'signal', priority: 1, kind: 'task', intent: 'outcome_report', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'batch', rationale: 'ok' }) }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
      },
    } as any;
    const judged = await judgeRequest(fakeModel, req('r3'), frame, 'fake-direct', ledger);
    assert.equal(judged.form, 'batch');
    assert.ok(captured.includes('历史行为证据'), 'judge prompt has the memory evidence block');
    assert.ok(captured.includes(later.id), 'judge prompt references the memory id');
    assert.ok(captured.includes('例「同类请求 r1」'), 'memory clips carry a bounded prior summary instead of raw ledger rows');
    const exposure = ledger.all().filter(e => e.kind === 'memory_exposure');
    assert.equal(exposure.length, 1);
    assert.equal((exposure[0] as any).stage, 'judge');
    assert.deepEqual((exposure[0] as any).memoryIds, [later.id]);
    assert.equal(new Ledger(join(ambientDir, 'ledger.jsonl')).all().filter(e => e.kind === 'memory_exposure').length, 0, 'no ambient ledger writes');
  } finally {
    if (savedDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = savedDir;
    if (savedRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = savedRuntime;
  }
});

test('prepareWithModel injects the memory block and records a prepare exposure on the explicit ledger', async () => {
  const savedDir = process.env.HOZO_ATTENTION_DIR;
  const savedRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-n3-prep-ambient-'));
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-n3-prep-explicit-')), 'l.jsonl'));
    const now = new Date();
    for (const e of positiveEvents(now)) ledger.append(e);
    const later = deriveMemories(ledger.all(), now).find(m => m.topic === 'timing' && m.claim.topic === 'timing' && m.claim.direction === 'later')!;
    let captured = '';
    const fakeModel = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prep', supportedUrls: {},
      doGenerate: async (options: any) => {
        captured = JSON.stringify(options.prompt ?? options);
        return { content: [{ type: 'text', text: '【结论】处理这个请求' }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
      },
    } as any;
    const allocation = { requestIds: ['r3'], disposition: 'accept' as const, release: 'wait' as const, execution: 'n/a' as const, form: 'batch' as const, priority: 1, visibility: 'listed' as const, mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: now.toISOString() };
    const prepared = await prepareWithModel(req('r3'), allocation, frame, fakeModel, 'fake-prep', ledger);
    assert.ok(prepared);
    assert.ok(captured.includes('历史行为证据'));
    assert.ok(captured.includes(later.id));
    const exposures = ledger.all().filter(e => e.kind === 'memory_exposure');
    assert.equal(exposures.length, 1);
    assert.equal((exposures[0] as any).stage, 'prepare');
  } finally {
    if (savedDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = savedDir;
    if (savedRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = savedRuntime;
  }
});


function streamedText(text: string) {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: 'stream-start', warnings: [] });
        controller.enqueue({ type: 'text-start', id: '1' });
        controller.enqueue({ type: 'text-delta', id: '1', delta: text });
        controller.enqueue({ type: 'text-end', id: '1' });
        controller.enqueue({ type: 'finish', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } });
        controller.close();
      },
    }),
    rawCall: { rawPrompt: null, rawSettings: {} },
    rawResponse: { headers: {} },
  };
}

test('runtime judge path injects the memory block and writes exposure on the explicit ledger', async () => {
  const savedDir = process.env.HOZO_ATTENTION_DIR;
  const savedRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-n3-runtime-ambient-'));
  process.env.HOZO_ATTENTION_RUNTIME = '1';
  try {
    const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-n3-runtime-explicit-')), 'l.jsonl'));
    const now = new Date();
    for (const e of positiveEvents(now)) ledger.append(e);
    const later = deriveMemories(ledger.all(), now).find(m => m.topic === 'timing' && m.claim.topic === 'timing' && m.claim.direction === 'later')!;
    let captured: any;
    const model = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake-runtime', supportedUrls: {},
      doGenerate: async () => { throw new Error('runtime path must not call generateText'); },
      doStream: async (call: any) => {
        captured = call;
        return streamedText(JSON.stringify({ class: 'signal', priority: 1, kind: 'task', intent: 'outcome_report', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'batch', rationale: 'runtime ok' }));
      },
    } as any;
    const judged = await judgeRequest(model, req('r3'), frame, 'fake-runtime', ledger);
    assert.equal(judged.form, 'batch');
    const text = JSON.stringify(captured);
    assert.ok(text.includes('历史行为证据'), 'runtime prompt includes memory block');
    assert.ok(text.includes(later.id), 'runtime prompt includes memory id');
    const exposures = ledger.all().filter(e => e.kind === 'memory_exposure');
    assert.equal(exposures.length, 1);
    assert.equal((exposures[0] as any).stage, 'judge');
    assert.deepEqual((exposures[0] as any).memoryIds, [later.id]);
  } finally {
    if (savedDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = savedDir;
    if (savedRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = savedRuntime;
  }
});


test('judgeRequest and prepareWithModel inject the Hozo-maintained MEMORY.md index and expose it', async () => {
  const savedDir = process.env.HOZO_ATTENTION_DIR;
  const savedRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-memory-index-ambient-'));
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    const dir = mkdtempSync(join(tmpdir(), 'hozo-memory-index-explicit-'));
    const ledger = new Ledger(join(dir, 'l.jsonl'));
    attentionMemoryStore(ledger.filePath).save({ name: 'Deploy windows', description: 'prefer small deploy windows', type: 'feedback', content: 'TOPIC-ONLY-MARKER: run in small windows.' });
    const allocation = { requestIds: ['r-file'], disposition: 'accept' as const, release: 'wait' as const, execution: 'n/a' as const, form: 'batch' as const, priority: 1, visibility: 'listed' as const, mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: new Date().toISOString() };
    let prepCaptured = '';
    const prepModel = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prep', supportedUrls: {}, doGenerate: async (options: any) => { prepCaptured = JSON.stringify(options.prompt ?? options); return { content: [{ type: 'text', text: '【结论】处理这个请求' }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] }; } } as any;
    await prepareWithModel(req('r-file'), allocation, frame, prepModel, 'fake-prep', ledger);
    assert.ok(prepCaptured.includes('HOZO MEMORY.md'), 'prepare prompt carries the Hozo-maintained memory index label');
    assert.ok(prepCaptured.includes('prefer small deploy windows'), 'the index pointer is injected');
    assert.equal(prepCaptured.includes('TOPIC-ONLY-MARKER'), false, 'topic content is not auto-injected; it is read on demand through the memory tool');
    let judgeCaptured = '';
    const judgePayload = { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'memory index seen', intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['x'], impacts: ['y'], missing: [] }, rationale: 'ok' } };
    const judgeModel = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-judge', supportedUrls: {}, doGenerate: async (options: any) => { judgeCaptured = JSON.stringify(options.prompt ?? options); return { content: [{ type: 'text', text: JSON.stringify(judgePayload) }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] }; } } as any;
    await judgeRequest(judgeModel, req('r-file'), frame, 'fake-judge', ledger);
    assert.ok(judgeCaptured.includes('HOZO MEMORY.md'));
    assert.ok(judgeCaptured.includes('prefer small deploy windows'));
    const exposures = ledger.all().filter(e => e.kind === 'memory_exposure') as any[];
    assert.equal(exposures.length, 2);
    assert.ok(exposures.every(e => e.memoryIds.includes('file-memory:index')));
  } finally {
    if (savedDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = savedDir;
    if (savedRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = savedRuntime;
  }
});

test('prepareWithModel injects bounded Dozing-cat references and records the offered card ids', async () => {
  const savedDir = process.env.HOZO_ATTENTION_DIR;
  const savedRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-card-prep-ambient-'));
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-card-prep-')), 'l.jsonl'));
    const now = new Date();
    const request: AttentionRequest = { id: 'card-prep-1', source: 'dsh', summary: 'Permission approval: allow tool Bash', class: 'decide', priority: 2, sourceRef: { toolName: 'Bash', secret_token: 'sk-card-secret' } };
    let captured = '';
    const fakeModel = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prep', supportedUrls: {},
      doGenerate: async (options: any) => {
        captured = JSON.stringify(options.prompt ?? options);
        return { content: [{ type: 'text', text: '【结论】参考了只读卡片' }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
      },
    } as any;
    const allocation = { requestIds: [request.id], disposition: 'accept' as const, release: 'wait' as const, execution: 'n/a' as const, form: 'now' as const, priority: 2, visibility: 'surfaced' as const, mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: now.toISOString() };
    const prepared = await prepareWithModel(request, allocation, frame, fakeModel, 'fake-prep', ledger);
    assert.match(captured, /DOZING-CAT CARDS/);
    assert.match(captured, /dc-agent-permission-system/);
    assert.match(captured, /Dozing-cat wiki\/concepts\/agent-permission-system\.md/);
    assert.match(captured, /通用只读参考/);
    assert.equal(captured.includes('sk-card-secret'), false);
    assert.deepEqual(prepared.references, ['dc-agent-permission-system'], 'the prepared result records which read-only card was offered');
  } finally {
    if (savedDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = savedDir;
    if (savedRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = savedRuntime;
  }
});
