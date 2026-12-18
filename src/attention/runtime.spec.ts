import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { judgeWithRuntime as judgeWithRuntimeImpl, transformWithRuntime as transformWithRuntimeImpl } from './runtime.js';
import { judgeRequest as judgeRequestImpl } from './judge.js';
import { prepareWithModel as prepareWithModelImpl } from './prepare.js';
import { Ledger } from './ledger.js';
const judgeRequest = (model: any, request: any, frame: any, modelId?: any) => judgeRequestImpl(model, request, frame, modelId, new Ledger(ledgerPath()));
const prepareWithModel = (request: any, allocation: any, frame: any, model: any, modelId?: any) => prepareWithModelImpl(request, allocation, frame, model, modelId, new Ledger(ledgerPath()));
const judgeWithRuntime = (model: any, request: any, frame: any, modelId?: any) => judgeWithRuntimeImpl(model, request, frame, modelId, '', new Ledger(ledgerPath()));
const transformWithRuntime = (model: any, request: any, allocation: any, frame: any, modelId?: any) => transformWithRuntimeImpl(model, request, allocation, frame, modelId, new Ledger(ledgerPath()));
import { tracesDir, usagePath, ledgerPath } from './home.js';
import { readStageSpans } from './spans.js';
import type { Allocation, AttentionRequest, Frame } from './core/types.js';

function fakeModel(text: string) {
  return {
    specificationVersion: 'v2',
    provider: 'fake',
    modelId: 'fake-judge',
    supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: 'text', text }],
      finishReason: 'stop',
      usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
      warnings: [],
    }),
    doStream: async () => ({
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
    }),
  } as any;
}


function fakeSequenceModel(texts: string[]) {
  let index = 0;
  const next = () => texts[Math.min(index++, texts.length - 1)];
  return {
    specificationVersion: 'v2',
    provider: 'fake',
    modelId: 'fake-sequence',
    supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: 'text', text: next() }],
      finishReason: 'stop',
      usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
      warnings: [],
    }),
    doStream: async () => {
      const text = next();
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
    },
  } as any;
}

test('transformWithRuntime returns an llm plan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-runtime-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const request: AttentionRequest = { id: 't1', source: 'test', summary: 'CI 红了', class: 'signal', priority: 1 };
    const frame: Frame = { domain: 'work', version: 9, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const allocation: Allocation = { requestIds: ['t1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], bucket: 'investment', revision: 1, reason: 'signal batched', decidedAt: 't' };
    const plan = JSON.stringify({ kind: 'progressive', reason: 'llm signal', withheld: ['细节'], disclosure: { level: 'signal', next: 'summary' } });
    const result = await transformWithRuntime(fakeModel(plan), request, allocation, frame, 'fake-transform');
    assert.equal(result.plan.kind, 'progressive');
    assert.equal(result.plan.source, 'llm');
    assert.deepEqual(result.plan.withheld, ['细节']);
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
  }
});

test('prepareWithModel uses the llm transform when enabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-runtime-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  const prevTransform = process.env.HOZO_ATTENTION_TRANSFORM_LLM;
  process.env.HOZO_ATTENTION_DIR = dir;
  process.env.HOZO_ATTENTION_RUNTIME = '1';
  process.env.HOZO_ATTENTION_TRANSFORM_LLM = '1';
  try {
    const request: AttentionRequest = { id: 't2', source: 'test', summary: '低优先级信号', class: 'signal', priority: 1 };
    const frame: Frame = { domain: 'work', version: 9, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const allocation: Allocation = { requestIds: ['t2'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], bucket: 'investment', revision: 1, reason: 'signal batched', decidedAt: 't' };
    const plan = JSON.stringify({ kind: 'progressive', reason: 'llm signal', withheld: ['细节'], disclosure: { level: 'signal', next: 'summary' } });
    const prepared = await prepareWithModel(request, allocation, frame, fakeSequenceModel(['【结论】LLM', plan]), 'fake-sequence');
    assert.equal(prepared.transform?.source, 'llm');
    assert.equal(prepared.transform?.kind, 'progressive');
    assert.equal(prepared.kind, 'signal_line');
    assert.doesNotMatch(prepared.content, /【结论】LLM/);
    assert.equal(prepared.transform?.disclosure?.next, 'summary');
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
    if (prevTransform === undefined) delete process.env.HOZO_ATTENTION_TRANSFORM_LLM; else process.env.HOZO_ATTENTION_TRANSFORM_LLM = prevTransform;
  }
});
test('judgeWithRuntime runs through the harness and writes trace/usage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-runtime-'));
  const previous = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const request: AttentionRequest = { id: 'r1', source: 'test', summary: '选择方案 A', class: 'decide', priority: 2 };
    const frame: Frame = { domain: 'work', version: 8, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const text = JSON.stringify({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'fake' });
    const result = await judgeWithRuntime(fakeModel(text), request, frame, 'fake-judge');
    assert.equal(result.output.class, 'decide');
    assert.equal(result.output.form, 'now');
    assert.equal(result.stopReason, 'completed');
    assert.ok(result.usage.totalTokens > 0);
    assert.ok(existsSync(tracesDir()));
    assert.ok(readdirSync(tracesDir()).length > 0);
    assert.match(readFileSync(usagePath(), 'utf8'), /fake-judge/);
  } finally {
    if (previous === undefined) delete process.env.HOZO_ATTENTION_DIR;
    else process.env.HOZO_ATTENTION_DIR = previous;
  }
});


test('prepareWithModel uses the runtime when the flag is set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-runtime-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevFlag = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_DIR = dir;
  process.env.HOZO_ATTENTION_RUNTIME = '1';
  try {
    const request: AttentionRequest = { id: 'r3', source: 'test', summary: '选择方案 C', class: 'decide', priority: 2 };
    const frame: Frame = { domain: 'work', version: 8, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const allocation: Allocation = { requestIds: ['r3'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], bucket: 'exception', revision: 1, reason: 'decide', decidedAt: '2026-12-14T00:00:00Z' };
    const prepared = await prepareWithModel(request, allocation, frame, fakeModel('【结论】选 C\n【关键依据】测试\n【不回复默认】wait / now'), 'fake-judge');
    assert.equal(prepared.engine, 'llm');
    assert.match(prepared.content, /选 C/);
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevFlag === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevFlag;
  }
});
test('judgeRequest uses the runtime when the flag is set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-runtime-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevFlag = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_DIR = dir;
  process.env.HOZO_ATTENTION_RUNTIME = '1';
  try {
    const request: AttentionRequest = { id: 'r2', source: 'test', summary: '选择方案 B', class: 'decide', priority: 2 };
    const frame: Frame = { domain: 'work', version: 8, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const text = JSON.stringify({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'fake flag' });
    const result = await judgeRequest(fakeModel(text), request, frame, 'fake-judge');
    assert.equal(result.rationale, 'fake flag');
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevFlag === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevFlag;
  }
});

test('prepare records a stage span when transform runtime fails and keeps the rule-based transform', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-runtime-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  const prevTransform = process.env.HOZO_ATTENTION_TRANSFORM_LLM;
  process.env.HOZO_ATTENTION_DIR = dir;
  process.env.HOZO_ATTENTION_RUNTIME = '1';
  process.env.HOZO_ATTENTION_TRANSFORM_LLM = '1';
  try {
    let streams = 0;
    const model = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake-transform-fail', supportedUrls: {},
      doGenerate: async () => { throw new Error('direct must not be used'); },
      doStream: async () => {
        streams++;
        if (streams === 1) {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: '1' });
                controller.enqueue({ type: 'text-delta', id: '1', delta: '【结论】prepare before transform failure' });
                controller.enqueue({ type: 'text-end', id: '1' });
                controller.enqueue({ type: 'finish', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } });
                controller.close();
              },
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
            rawResponse: { headers: {} },
          };
        }
        throw new Error('transform provider down');
      },
    } as any;
    const request: AttentionRequest = { id: 't-transform-fail', source: 'test', summary: '低优先级信号', class: 'signal', priority: 1 };
    const frame: Frame = { domain: 'work', version: 9, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const allocation: Allocation = { requestIds: ['t-transform-fail'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], bucket: 'investment', revision: 1, reason: 'signal batched', decidedAt: 't' };
    const prepared = await prepareWithModel(request, allocation, frame, model, 'fake-transform-fail');
    assert.equal(prepared.engine, 'llm');
    assert.equal(prepared.transform?.source, 'rule');
    assert.equal(prepared.kind, 'signal_line');
    assert.equal(streams, 2);
    const spans = readStageSpans(20).filter(span => span.requestId === 't-transform-fail');
    assert.deepEqual(spans.map(span => span.stage), ['prepare', 'transform']);
    assert.equal(spans[0].engine, 'runtime');
    assert.equal(spans[0].stopReason, 'completed');
    assert.equal(spans[0].error, undefined);
    assert.equal(spans[0].inputTokens, 5);
    assert.equal(spans[1].engine, 'runtime');
    assert.equal(spans[1].fallback, 'rule-transform');
    assert.equal(spans[1].stopReason, 'error');
    assert.match(spans[1].error ?? '', /transform provider down/);
    assert.ok(spans[1].traceId, 'failed transform attempt must record its runtime trace');
    assert.equal(spans[1].costKnown, false);
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
    if (prevTransform === undefined) delete process.env.HOZO_ATTENTION_TRANSFORM_LLM; else process.env.HOZO_ATTENTION_TRANSFORM_LLM = prevTransform;
  }
});
