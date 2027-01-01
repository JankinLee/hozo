import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { attentionRuntimeEnabled } from './runtime.js';
import { judgeRequest as judgeRequestImpl } from './judge.js';
import { prepareWithModel as prepareWithModelImpl } from './prepare.js';
import { Ledger } from '../infrastructure/ledger.js';
import { ledgerPath } from '../infrastructure/home.js';
const judgeRequest = (model: any, request: any, frame: any, modelId?: any) => judgeRequestImpl(model, request, frame, modelId, new Ledger(ledgerPath()));
const prepareWithModel = (request: any, allocation: any, frame: any, model: any, modelId?: any) => prepareWithModelImpl(request, allocation, frame, model, modelId, new Ledger(ledgerPath()));
import { readJudgeSpans, readStageSpans, summarizeJudgeSpans } from '../infrastructure/spans.js';
import { tracesDir, usagePath } from '../infrastructure/home.js';
import { computeCost } from '../../usage/tracker.js';
import type { Allocation, AttentionRequest, Frame } from '../core/types.js';

const frame: Frame = {
  domain: 'work', version: 8, status: 'active', todo: [], goal: [{ id: 'g1', text: '发布' }],
  inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {},
};

function request(id: string): AttentionRequest {
  return { id, source: 'test', summary: '选择方案 A', class: 'decide', priority: 2 };
}

const allocation: Allocation = {
  requestIds: ['prep1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2,
  visibility: 'surfaced', mergedFrom: [], priorRefs: [], bucket: 'exception', revision: 1,
  reason: 'decide', decidedAt: '2026-12-16T00:00:00Z',
};

const judgeJson = (rationale: string) => JSON.stringify({
  class: 'decide', priority: 2, kind: 'decision',
  v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 },
  form: 'now', rationale, intent: 'decision',
  m10: { sufficiency: 'sufficient', grounds: { analyzed: ['x'], impacts: ['y'], missing: [] }, rationale: 'ok' },
});

function streamed(text: string) {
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

function streamingTextModel(text: string, onStream?: () => void) {
  return {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-runtime', supportedUrls: {},
    doGenerate: async () => { throw new Error('direct generateText must not be called on the default runtime path'); },
    doStream: async () => { onStream?.(); return streamed(text); },
  } as any;
}

function directTextModel(text: string) {
  return {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-direct', supportedUrls: {},
    doGenerate: async () => ({ content: [{ type: 'text', text }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, warnings: [] }),
    doStream: async () => { throw new Error('stream must not be used on the explicit direct rollback path'); },
  } as any;
}

function failingStreamModel(text: string, counts: { streams: number; generates: number }) {
  return {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-fallback', supportedUrls: {},
    doGenerate: async () => {
      counts.generates++;
      return { content: [{ type: 'text', text }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, warnings: [] };
    },
    doStream: async () => { counts.streams++; throw new Error('stream unavailable'); },
  } as any;
}

function partialRuntimeFailureModel(directText: string, counts: { streams: number; generates: number }) {
  return {
    specificationVersion: 'v2', provider: 'fake', modelId: 'deepseek-flash', supportedUrls: {},
    doGenerate: async () => {
      counts.generates++;
      return { content: [{ type: 'text', text: directText }], finishReason: 'stop', usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 }, warnings: [] };
    },
    doStream: async () => {
      counts.streams++;
      if (counts.streams === 1) {
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'tool-input-start', id: 'call1', toolName: 'frame_context' });
              controller.enqueue({ type: 'tool-input-delta', id: 'call1', delta: '{}' });
              controller.enqueue({ type: 'tool-input-end', id: 'call1' });
              controller.enqueue({ type: 'tool-call', toolCallId: 'call1', toolName: 'frame_context', input: '{}' });
              controller.enqueue({ type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 } });
              controller.close();
            },
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
          rawResponse: { headers: {} },
        };
      }
      throw new Error('provider stream down');
    },
  } as any;
}

function emptyStopModel(directText: string, counts: { streams: number; generates: number }) {
  return {
    specificationVersion: 'v2', provider: 'fake', modelId: 'deepseek-flash', supportedUrls: {},
    doGenerate: async () => {
      counts.generates++;
      return { content: [{ type: 'text', text: directText }], finishReason: 'stop', usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 }, warnings: [] };
    },
    doStream: async () => {
      counts.streams++;
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'finish', finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } });
            controller.close();
          },
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
        rawResponse: { headers: {} },
      };
    },
  } as any;
}

function loopDetectionModel(directText: string, counts: { streams: number; generates: number }) {
  return {
    specificationVersion: 'v2', provider: 'fake', modelId: 'deepseek-flash', supportedUrls: {},
    doGenerate: async () => {
      counts.generates++;
      return { content: [{ type: 'text', text: directText }], finishReason: 'stop', usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 }, warnings: [] };
    },
    doStream: async () => {
      counts.streams++;
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            for (let i = 0; i < 12; i++) {
              const id = 'loop' + i;
              controller.enqueue({ type: 'tool-input-start', id, toolName: 'frame_context' });
              controller.enqueue({ type: 'tool-input-delta', id, delta: '{}' });
              controller.enqueue({ type: 'tool-input-end', id });
              controller.enqueue({ type: 'tool-call', toolCallId: id, toolName: 'frame_context', input: '{}' });
            }
            controller.enqueue({ type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } });
            controller.close();
          },
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
        rawResponse: { headers: {} },
      };
    },
  } as any;
}

function streamingToolThenTextModel(finalText: string) {
  let calls = 0;
  return {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-tool-judge', supportedUrls: {},
    doGenerate: async () => { throw new Error('direct generateText must not be called on the default runtime path'); },
    doStream: async () => {
      const first = calls++ === 0;
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            if (first) {
              controller.enqueue({ type: 'tool-input-start', id: 'call1', toolName: 'frame_context' });
              controller.enqueue({ type: 'tool-input-delta', id: 'call1', delta: '{}' });
              controller.enqueue({ type: 'tool-input-end', id: 'call1' });
              controller.enqueue({ type: 'tool-call', toolCallId: 'call1', toolName: 'frame_context', input: '{}' });
              controller.enqueue({ type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } });
            } else {
              controller.enqueue({ type: 'text-start', id: '1' });
              controller.enqueue({ type: 'text-delta', id: '1', delta: finalText });
              controller.enqueue({ type: 'text-end', id: '1' });
              controller.enqueue({ type: 'finish', finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } });
            }
            controller.close();
          },
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
        rawResponse: { headers: {} },
      };
    },
  } as any;
}

type SavedEnv = { dir?: string; config?: string; runtime?: string; transform?: string };
function saveEnv(): SavedEnv {
  return { dir: process.env.HOZO_ATTENTION_DIR, config: process.env.HOZO_CONFIG, runtime: process.env.HOZO_ATTENTION_RUNTIME, transform: process.env.HOZO_ATTENTION_TRANSFORM_LLM };
}
function restoreEnv(saved: SavedEnv): void {
  const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  restore('HOZO_ATTENTION_DIR', saved.dir);
  restore('HOZO_CONFIG', saved.config);
  restore('HOZO_ATTENTION_RUNTIME', saved.runtime);
  restore('HOZO_ATTENTION_TRANSFORM_LLM', saved.transform);
}

/** Fresh state dir + config; `runtime` undefined writes `{}` so schema defaults apply. */
function isolatedConfig(runtime?: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-runtime-default-'));
  process.env.HOZO_ATTENTION_DIR = dir;
  delete process.env.HOZO_ATTENTION_RUNTIME;
  delete process.env.HOZO_ATTENTION_TRANSFORM_LLM;
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify(runtime === undefined ? {} : { attention: { runtime } }));
  process.env.HOZO_CONFIG = cfg;
  return cfg;
}

test('attentionRuntimeEnabled: config attention.runtime is the setting; env explicitly overrides it', () => {
  const saved = saveEnv();
  try {
    const cfg = isolatedConfig(undefined);
    assert.equal(attentionRuntimeEnabled(), true, 'schema default is runtime on');
    process.env.HOZO_ATTENTION_RUNTIME = '0';
    assert.equal(attentionRuntimeEnabled(), false, 'env 0 explicitly rolls back');
    delete process.env.HOZO_ATTENTION_RUNTIME;
    writeFileSync(cfg, JSON.stringify({ attention: { runtime: false } }));
    assert.equal(attentionRuntimeEnabled(), false, 'config false selects direct rollback');
    process.env.HOZO_ATTENTION_RUNTIME = '1';
    assert.equal(attentionRuntimeEnabled(), true, 'env 1 overrides config false');
    writeFileSync(cfg, '{}');
    delete process.env.HOZO_ATTENTION_RUNTIME;
    assert.equal(attentionRuntimeEnabled(), true, 'missing runtime field uses schema default');
  } finally { restoreEnv(saved); }
});

test('default judgeRequest runs runtime, calls frame_context and injects the read-only context', async () => {
  const saved = saveEnv();
  try {
    isolatedConfig(undefined);
    const judged = await judgeRequest(streamingToolThenTextModel(judgeJson('runtime tool default')), request('tool-judge'), frame, 'fake-tool-judge');
    assert.equal(judged.rationale, 'runtime tool default');
    const span = readJudgeSpans(5).at(-1);
    assert.equal(span?.requestId, 'tool-judge');
    assert.equal(span?.engine, 'runtime');
    assert.ok(span?.traceId, 'runtime judge must write a trace id');
    assert.ok(span?.context?.sections.some(s => s.id === 'request'), 'judge span records the ContextPack manifest');
    const traceText = readFileSync(join(tracesDir(), span!.traceId! + '.jsonl'), 'utf8');
    assert.match(traceText, /tool-result/, 'default judge must actually receive a tool result via ToolRegistry');
    assert.match(traceText, /frame_context/, 'frame_context must be present in the trace');
    assert.match(traceText, /只读上下文：/, 'default judge must receive the shared read-only context block');
    assert.match(traceText, /FRAME work/);
  } finally { restoreEnv(saved); }
});

test('default prepareWithModel uses the streaming runtime path (doGenerate would throw)', async () => {
  const saved = saveEnv();
  try {
    isolatedConfig(undefined);
    const prepared = await prepareWithModel(request('prep1'), allocation, frame, streamingTextModel('【结论】runtime prepare'), 'fake-runtime');
    assert.equal(prepared.engine, 'llm');
    assert.ok(readStageSpans(10).some(span => span.requestId === 'prep1' && span.context?.sections.some(s => s.id === 'request')), 'prepare span records its ContextPack manifest');
    assert.match(prepared.content, /runtime prepare/);
    const files = readdirSync(tracesDir());
    assert.ok(files.length > 0, 'runtime prepare must write a trace');
    const traceText = readFileSync(join(tracesDir(), files[0]), 'utf8');
    assert.match(traceText, /只读上下文：/);
  } finally { restoreEnv(saved); }
});

test('explicit env rollback HOZO_ATTENTION_RUNTIME=0 uses direct generateText and records a direct span', async () => {
  const saved = saveEnv();
  try {
    isolatedConfig(true);
    process.env.HOZO_ATTENTION_RUNTIME = '0';
    const judged = await judgeRequest(directTextModel(judgeJson('direct rollback')), request('direct-env'), frame, 'fake-direct');
    assert.equal(judged.rationale, 'direct rollback');
    const span = readJudgeSpans(5).at(-1);
    assert.equal(span?.engine, 'direct');
    assert.equal(span?.fallback, undefined);
  } finally { restoreEnv(saved); }
});

test('config attention.runtime=false uses direct generateText without env flag (and is not marked fallback)', async () => {
  const saved = saveEnv();
  try {
    isolatedConfig(false);
    const judged = await judgeRequest(directTextModel(judgeJson('config rollback')), request('direct-config'), frame, 'fake-direct');
    assert.equal(judged.rationale, 'config rollback');
    const span = readJudgeSpans(5).at(-1);
    assert.equal(span?.engine, 'direct');
    assert.equal(span?.fallback, undefined);
  } finally { restoreEnv(saved); }
});

test('runtime failure falls back to direct generateText and records fallback=runtime-error on the judge span', async () => {
  const saved = saveEnv();
  try {
    isolatedConfig(undefined);
    const counts = { streams: 0, generates: 0 };
    const judged = await judgeRequest(failingStreamModel(judgeJson('runtime failed then direct'), counts), request('fallback-judge'), frame, 'fake-fallback');
    assert.equal(judged.rationale, 'runtime failed then direct');
    assert.ok(counts.streams >= 1, 'runtime must be attempted first');
    assert.ok(counts.generates >= 1, 'direct generateText must be the fallback');
    const span = readJudgeSpans(5).at(-1);
    assert.equal(span?.engine, 'direct');
    assert.equal(span?.fallback, 'runtime-error');
  } finally { restoreEnv(saved); }
});

test('prepare runtime failure falls back to direct generateText (both paths observed)', async () => {
  const saved = saveEnv();
  try {
    isolatedConfig(undefined);
    const counts = { streams: 0, generates: 0 };
    const prepared = await prepareWithModel(request('prep1'), allocation, frame, failingStreamModel('【结论】fallback prepare', counts), 'fake-fallback');
    assert.equal(prepared.engine, 'llm');
    assert.match(prepared.content, /fallback prepare/);
    assert.ok(counts.streams >= 1, 'runtime must be attempted first');
    assert.ok(counts.generates >= 1, 'direct generateText must be the fallback');
  } finally { restoreEnv(saved); }
});

test('runtime passes stage model provider options (thinking / reasoningEffort) without relying on the legacy global', async () => {
  const saved = saveEnv();
  try {
    const cfg = isolatedConfig(undefined);
    writeFileSync(cfg, JSON.stringify({
      model: { provider: 'deepseek', name: 'deepseek-flash', thinking: true, reasoningEffort: 'high' },
      attention: { judge: { thinking: false, reasoningEffort: 'low' }, prepare: { thinking: true, reasoningEffort: 'max' } },
    }));
    let capturedJudge: any;
    const judgeModel = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake-opts', supportedUrls: {},
      doGenerate: async () => { throw new Error('direct must not be used'); },
      doStream: async (call: any) => { capturedJudge = call; return streamed(judgeJson('provider opts')); },
    } as any;
    await judgeRequest(judgeModel, request('opts-judge'), frame, 'fake-opts');
    assert.deepEqual(capturedJudge?.providerOptions?.deepseek, { thinking: { type: 'disabled' }, reasoningEffort: 'low' });
    assert.equal(capturedJudge?.providerOptions?.openai?.parallelToolCalls, true);
    let capturedPrepare: any;
    const prepareModel = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake-opts', supportedUrls: {},
      doGenerate: async () => { throw new Error('direct must not be used'); },
      doStream: async (call: any) => { capturedPrepare = call; return streamed('【结论】provider options prepare'); },
    } as any;
    await prepareWithModel(request('prep1'), allocation, frame, prepareModel, 'fake-opts');
    assert.deepEqual(capturedPrepare?.providerOptions?.deepseek, { thinking: { type: 'enabled' }, reasoningEffort: 'max' });
  } finally { restoreEnv(saved); }
});

test('judge fallback span totals the failed runtime attempt usage plus direct success and keeps both traces', async () => {
  const saved = saveEnv();
  try {
    isolatedConfig(undefined);
    const counts = { streams: 0, generates: 0 };
    const judged = await judgeRequest(partialRuntimeFailureModel(judgeJson('after partial runtime'), counts), request('fallback-accounting'), frame, 'deepseek-flash');
    assert.equal(judged.rationale, 'after partial runtime');
    assert.equal(counts.streams, 2);
    assert.equal(counts.generates, 1);
    const span = readJudgeSpans(5).at(-1)!;
    assert.equal(span.fallback, 'runtime-error');
    assert.equal(span.engine, 'direct');
    assert.equal(span.inputTokens, 18, 'runtime 11 + direct 7');
    assert.equal(span.outputTokens, 6, 'runtime 2 + direct 4');
    assert.equal(span.runtimeInputTokens, 11);
    assert.equal(span.runtimeOutputTokens, 2);
    assert.equal(span.runtimeStopReason, 'error');
    assert.equal(span.costKnown, false, 'incomplete runtime usage is a lower bound, not a known total');
    assert.equal(span.usageIncomplete, true);
    assert.equal(span.cost, computeCost('deepseek-flash', { inputTokens: 18, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0 }));
    const summary = summarizeJudgeSpans([span]);
    assert.equal(summary.knownCost, 0, 'lower-bound usage must not enter knownCost');
    assert.equal(summary.unknownCost, 1);
    assert.ok(span.runtimeTraceId, 'failed runtime trace must be linked');
    assert.ok(span.traceId, 'direct success trace must remain linked');
    assert.notEqual(span.runtimeTraceId, span.traceId);
    assert.match(readFileSync(join(tracesDir(), span.runtimeTraceId! + '.jsonl'), 'utf8'), /"status":"failed"/);
    assert.match(readFileSync(join(tracesDir(), span.traceId! + '.jsonl'), 'utf8'), /"status":"completed"/);
    const usage = readFileSync(usagePath(), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(usage.reduce((n, row) => n + row.inputTokens, 0), 18);
    assert.equal(usage.reduce((n, row) => n + row.outputTokens, 0), 6);
  } finally { restoreEnv(saved); }
});

test('runtime stopReason is recorded when the runtime ends without a completed answer', async () => {
  const saved = saveEnv();
  try {
    isolatedConfig(undefined);
    const counts = { streams: 0, generates: 0 };
    const judged = await judgeRequest(emptyStopModel(judgeJson('empty stop then direct'), counts), request('fallback-stop-reason'), frame, 'deepseek-flash');
    assert.equal(judged.rationale, 'empty stop then direct');
    const span = readJudgeSpans(5).at(-1)!;
    assert.equal(span.fallback, 'runtime-error');
    assert.equal(span.runtimeStopReason, 'no_tool_call');
    assert.equal(span.runtimeInputTokens, 2);
    assert.equal(span.runtimeOutputTokens, 1);
    assert.equal(span.inputTokens, 9);
    assert.equal(span.outputTokens, 5);
    assert.equal(span.costKnown, true, 'usage from a normally returned runtime is complete');
    assert.equal(span.usageIncomplete, undefined);
    assert.ok(span.runtimeTraceId);
  } finally { restoreEnv(saved); }
});

test('prepare fallback records a stage span with combined usage and both traces', async () => {
  const saved = saveEnv();
  try {
    isolatedConfig(undefined);
    const counts = { streams: 0, generates: 0 };
    const prepared = await prepareWithModel(
      request('prep-fallback-accounting'),
      { ...allocation, requestIds: ['prep-fallback-accounting'] },
      frame,
      partialRuntimeFailureModel('【结论】prepared after runtime failed', counts),
      'deepseek-flash',
    );
    assert.equal(prepared.engine, 'llm');
    assert.match(prepared.content, /prepared after runtime failed/);
    const spans = readStageSpans(10).filter(span => span.requestId === 'prep-fallback-accounting');
    assert.equal(spans.length, 1);
    const span = spans[0];
    assert.equal(span.stage, 'prepare');
    assert.equal(span.engine, 'direct');
    assert.equal(span.fallback, 'runtime-error');
    assert.equal(span.inputTokens, 18);
    assert.equal(span.outputTokens, 6);
    assert.equal(span.runtimeInputTokens, 11);
    assert.equal(span.runtimeOutputTokens, 2);
    assert.equal(span.runtimeStopReason, 'error');
    assert.equal(span.costKnown, false, 'incomplete runtime usage is a lower bound, not a known total');
    assert.equal(span.usageIncomplete, true);
    assert.ok(span.runtimeTraceId);
    assert.ok(span.traceId);
    assert.notEqual(span.runtimeTraceId, span.traceId);
  } finally { restoreEnv(saved); }
});

test('transform LLM stays disabled when attention.runtime is false even if HOZO_ATTENTION_TRANSFORM_LLM=1', async () => {
  const saved = saveEnv();
  try {
    isolatedConfig(false);
    process.env.HOZO_ATTENTION_RUNTIME = '0';
    process.env.HOZO_ATTENTION_TRANSFORM_LLM = '1';
    let generates = 0, streams = 0;
    const model = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake-transform-gate', supportedUrls: {},
      doGenerate: async () => {
        generates++;
        return { content: [{ type: 'text', text: '【结论】direct prepare' }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, warnings: [] };
      },
      doStream: async () => { streams++; throw new Error('runtime must stay disabled for transform'); },
    } as any;
    const req: AttentionRequest = { ...request('prep-transform-gate'), class: 'signal', priority: 1 };
    const alloc: Allocation = { ...allocation, requestIds: ['prep-transform-gate'], form: 'batch', visibility: 'listed' };
    const prepared = await prepareWithModel(req, alloc, frame, model, 'fake-transform-gate');
    assert.equal(prepared.engine, 'llm');
    assert.equal(prepared.transform?.source, 'rule');
    assert.equal(streams, 0, 'runtime must not be used by transform when attention.runtime is false');
    assert.ok(generates >= 1);
    const spans = readStageSpans(10).filter(span => span.requestId === 'prep-transform-gate');
    assert.deepEqual(spans.map(span => span.stage), ['prepare']);
    assert.equal(spans[0].fallback, undefined);
  } finally { restoreEnv(saved); }
});

test('explicit direct rollback passes stage providerOptions to generateText', async () => {
  const saved = saveEnv();
  try {
    const cfg = isolatedConfig(undefined);
    writeFileSync(cfg, JSON.stringify({
      model: { provider: 'deepseek', name: 'deepseek-flash', thinking: true, reasoningEffort: 'high' },
      attention: { judge: { thinking: false, reasoningEffort: 'low' } },
    }));
    process.env.HOZO_ATTENTION_RUNTIME = '0';
    let captured: any;
    const model = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake-direct-opts', supportedUrls: {},
      doGenerate: async (call: any) => {
        captured = call;
        return { content: [{ type: 'text', text: judgeJson('direct with stage options') }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, warnings: [] };
      },
      doStream: async () => { throw new Error('stream must not be used on explicit rollback'); },
    } as any;
    const judged = await judgeRequest(model, request('direct-opts'), frame, 'fake-direct-opts');
    assert.equal(judged.rationale, 'direct with stage options');
    assert.deepEqual(captured?.providerOptions?.deepseek, { thinking: { type: 'disabled' }, reasoningEffort: 'low' });
  } finally { restoreEnv(saved); }
});

test('loop_detected fallback keeps the fetched runtime step usage (judge)', async () => {
  const saved = saveEnv();
  try {
    isolatedConfig(undefined);
    const counts = { streams: 0, generates: 0 };
    const judged = await judgeRequest(loopDetectionModel(judgeJson('loop detected then direct'), counts), request('loop-judge'), frame, 'deepseek-flash');
    assert.equal(judged.rationale, 'loop detected then direct');
    assert.equal(counts.streams, 1);
    assert.equal(counts.generates, 1);
    const span = readJudgeSpans(5).at(-1)!;
    assert.equal(span.fallback, 'runtime-error');
    assert.equal(span.runtimeStopReason, 'loop_detected');
    assert.equal(span.runtimeInputTokens, 100, 'step usage fetched before loop_detected must not be lost');
    assert.equal(span.runtimeOutputTokens, 50);
    assert.equal(span.inputTokens, 107);
    assert.equal(span.outputTokens, 54);
    assert.equal(span.usageIncomplete, undefined);
    assert.equal(span.costKnown, true);
    assert.ok(span.runtimeTraceId);
    const usage = readFileSync(usagePath(), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(usage.some(row => row.inputTokens === 100 && row.outputTokens === 50), 'runtime loop_detected step must be recorded in usage.jsonl');
  } finally { restoreEnv(saved); }
});

test('loop_detected fallback keeps the fetched runtime step usage (prepare)', async () => {
  const saved = saveEnv();
  try {
    isolatedConfig(undefined);
    const counts = { streams: 0, generates: 0 };
    const prepared = await prepareWithModel(
      request('loop-prepare'),
      { ...allocation, requestIds: ['loop-prepare'] },
      frame,
      loopDetectionModel('【结论】prepare after loop_detected', counts),
      'deepseek-flash',
    );
    assert.equal(prepared.engine, 'llm');
    assert.match(prepared.content, /prepare after loop_detected/);
    assert.equal(counts.streams, 1);
    assert.equal(counts.generates, 1);
    const spans = readStageSpans(10).filter(span => span.requestId === 'loop-prepare');
    assert.equal(spans.length, 1);
    const span = spans[0];
    assert.equal(span.stage, 'prepare');
    assert.equal(span.engine, 'direct');
    assert.equal(span.fallback, 'runtime-error');
    assert.equal(span.runtimeStopReason, 'loop_detected');
    assert.equal(span.runtimeInputTokens, 100);
    assert.equal(span.runtimeOutputTokens, 50);
    assert.equal(span.inputTokens, 107);
    assert.equal(span.outputTokens, 54);
    assert.equal(span.usageIncomplete, undefined);
    assert.equal(span.costKnown, true);
    assert.ok(span.runtimeTraceId);
    const usage = readFileSync(usagePath(), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(usage.some(row => row.inputTokens === 100 && row.outputTokens === 50), 'runtime loop_detected step must be recorded in usage.jsonl');
  } finally { restoreEnv(saved); }
});
