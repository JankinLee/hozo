import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { evidenceRuntimeMaxSteps, judgeWithRuntime as judgeWithRuntimeImpl, transformWithRuntime as transformWithRuntimeImpl } from './runtime.js';
import { judgeRequest as judgeRequestImpl } from './judge.js';
import { prepareWithModel as prepareWithModelImpl } from './prepare.js';
import { Ledger } from '../infrastructure/ledger.js';
const judgeRequest = (model: any, request: any, frame: any, modelId?: any) => judgeRequestImpl(model, request, frame, modelId, new Ledger(ledgerPath()));
const prepareWithModel = (request: any, allocation: any, frame: any, model: any, modelId?: any) => prepareWithModelImpl(request, allocation, frame, model, modelId, new Ledger(ledgerPath()));
const judgeWithRuntime = (model: any, request: any, frame: any, modelId?: any) => judgeWithRuntimeImpl(model, request, frame, modelId, '', new Ledger(ledgerPath()));
const transformWithRuntime = (model: any, request: any, allocation: any, frame: any, modelId?: any) => transformWithRuntimeImpl(model, request, allocation, frame, modelId, new Ledger(ledgerPath()));
import { tracesDir, usagePath, ledgerPath } from '../infrastructure/home.js';
import { readStageSpans } from '../infrastructure/spans.js';
import { normalizeDshQuestion } from '../adapters/integrations/dsh.js';
import type { Allocation, AttentionRequest, Frame } from '../core/types.js';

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
    rmSync(dir, { recursive: true, force: true });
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
    rmSync(dir, { recursive: true, force: true });
  }
});
test('judgeWithRuntime runs through the harness and writes trace/usage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-runtime-'));
  const previous = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const request: AttentionRequest = { id: 'r1', source: 'test', summary: '选择方案 A', class: 'decide', priority: 2 };
    const frame: Frame = { domain: 'work', version: 8, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const text = JSON.stringify({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'fake', intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['x'], impacts: ['y'], missing: [] }, rationale: 'ok' } });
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
    rmSync(dir, { recursive: true, force: true });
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
    rmSync(dir, { recursive: true, force: true });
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
    const text = JSON.stringify({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'fake flag', intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['x'], impacts: ['y'], missing: [] }, rationale: 'ok' } });
    const result = await judgeRequest(fakeModel(text), request, frame, 'fake-judge');
    assert.equal(result.rationale, 'fake flag');
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevFlag === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevFlag;
    rmSync(dir, { recursive: true, force: true });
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
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime judge receives the same structured DSH question payload in its ContextPack', async () => {
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hozo-runtime-ctx-'));
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const frame: Frame = {
      domain: 'work', version: 15, status: 'active', todo: [], goal: [{ id: 'g1', text: 'goal', doneWhen: 'done' }],
      inScope: [], outOfScope: ['纯通知'], never: ['noise'], notManaged: [], windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep' }],
      priorityRules: [], raw: {}, autonomy: { level: 2 },
    };
    const request = normalizeDshQuestion({
      kind: 'question_request', request_id: 'q-runtime', session_id: 's-secret', cwd: 'C:/secret', timeout_ms: 20000,
      questions: [{ id: 'q1', header: '部署', question: 'Which deployment window?', detail: 'Avoid the traffic peak', options: [{ label: 'Tonight', description: 'low impact' }, { label: 'Tomorrow' }] }],
    })!;
    const judged = JSON.stringify({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.6, monitor: 0.1, option: 0.7, risk: 0.7 }, form: 'now', rationale: 'runtime context', intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['x'], impacts: ['y'], missing: [] }, rationale: 'ok' } });
    const result = await judgeWithRuntimeImpl(fakeModel(judged), request, frame, 'fake-judge', '', new Ledger(ledgerPath()));
    const trace = readFileSync(join(tracesDir(), result.traceId + '.jsonl'), 'utf8');
    assert.match(trace, /只读上下文：/);
    assert.match(trace, /FRAME work v15/);
    assert.match(trace, /Which deployment window\?/);
    assert.match(trace, /Tonight — low impact/);
    assert.match(trace, /Avoid the traffic peak/);
    assert.equal(trace.includes('C:/secret'), false);
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime judge can call the read-only source_evidence tool once to read beyond the evidence budget', async () => {
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hozo-runtime-evidence-'));
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const evidenceText = 'EVIDENCE-HEAD ' + 'A'.repeat(4500) + 'RUNTIME_EVIDENCE_TAIL' + 'Z'.repeat(200);
    const request: AttentionRequest = {
      id: 'r-evidence', source: 'dsh', summary: evidenceText.slice(0, 400), evidenceText,
      class: 'outcome', priority: 1, kind: 'status',
    };
    const frame: Frame = {
      domain: 'work', version: 8, status: 'active', todo: [], goal: [{ id: 'g1', text: 'goal' }],
      inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {},
    };
    const judgeText = JSON.stringify({
      class: 'decide', priority: 2, kind: 'decision',
      v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'runtime evidence pagination', intent: 'decision',
      m10: { sufficiency: 'sufficient', grounds: { analyzed: ['x'], impacts: ['y'], missing: [] }, rationale: 'ok' },
    });
    let streams = 0;
    const toolNamesPerCall: string[][] = [];
    const model = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake-evidence-runtime', supportedUrls: {},
      doGenerate: async () => { throw new Error('direct generateText must not be called on the default runtime path'); },
      doStream: async (options: any) => {
        toolNamesPerCall.push(Array.isArray(options.tools) ? options.tools.map((tool: any) => String(tool?.name ?? '')) : Object.keys(options.tools ?? {}));
        const first = streams++ === 0;
        const input = JSON.stringify({ offset: 4450, limit: 300 });
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              if (first) {
                controller.enqueue({ type: 'tool-input-start', id: 'ev1', toolName: 'source_evidence' });
                controller.enqueue({ type: 'tool-input-delta', id: 'ev1', delta: input });
                controller.enqueue({ type: 'tool-input-end', id: 'ev1' });
                controller.enqueue({ type: 'tool-call', toolCallId: 'ev1', toolName: 'source_evidence', input });
                controller.enqueue({ type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } });
              } else {
                controller.enqueue({ type: 'text-start', id: '1' });
                controller.enqueue({ type: 'text-delta', id: '1', delta: judgeText });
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
    const result = await judgeWithRuntimeImpl(model, request, frame, 'fake-evidence-runtime', '', new Ledger(ledgerPath()));
    assert.equal(result.stopReason, 'completed');
    assert.equal(result.output.rationale, 'runtime evidence pagination');
    assert.equal(streams, 2, 'maxSteps=2: one tool call then the final judge JSON');
    assert.ok(toolNamesPerCall[0].includes('source_evidence'), 'runtime judge is offered source_evidence: ' + toolNamesPerCall[0].join(','));
    const trace = readFileSync(join(tracesDir(), result.traceId + '.jsonl'), 'utf8');
    assert.match(trace, /source_evidence/, 'the trace records the source_evidence tool call');
    assert.match(trace, /offset: 4450/, 'the returned fragment carries its offset/total header');
    assert.match(trace, /RUNTIME_EVIDENCE_TAIL/, 'the tool result returns evidence beyond the 1800-char section budget');
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime judge pages through multi-page source_evidence using nextOffset and reaches the tail before final JSON', async () => {
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'hozo-runtime-evidence-pages-'));
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const evidenceText = 'EVIDENCE-HEAD ' + 'A'.repeat(7000) + ' MULTI_PAGE_TAIL ' + 'Z'.repeat(500);
    const request: AttentionRequest = {
      id: 'r-evidence-pages', source: 'dsh', summary: evidenceText.slice(0, 400), evidenceText,
      class: 'outcome', priority: 1, kind: 'status',
    };
    assert.equal(evidenceRuntimeMaxSteps('judge', request), 3, 'two 6000-char evidence pages + one final JSON step');
    assert.equal(evidenceRuntimeMaxSteps('prepare', request), 3);
    assert.equal(evidenceRuntimeMaxSteps('transform', request), 2, 'transform keeps the legacy 2-step budget');
    assert.equal(evidenceRuntimeMaxSteps('judge', { ...request, evidenceText: 'short' }), 2);
    assert.equal(evidenceRuntimeMaxSteps('judge', { ...request, evidenceText: 'X'.repeat(40000) }), 7, 'hard cap: 6 pages + final step');
    const frame: Frame = {
      domain: 'work', version: 8, status: 'active', todo: [], goal: [{ id: 'g1', text: 'goal' }],
      inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {},
    };
    const judgeText = JSON.stringify({
      class: 'decide', priority: 2, kind: 'decision',
      v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'runtime multi-page evidence', intent: 'decision',
      m10: { sufficiency: 'sufficient', grounds: { analyzed: ['x'], impacts: ['y'], missing: [] }, rationale: 'ok' },
    });
    let streams = 0;
    let firstPage: any;
    let secondPage: any;
    const toolNamesPerCall: string[][] = [];
    const model = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake-multipage-runtime', supportedUrls: {},
      doGenerate: async () => { throw new Error('direct generateText must not be called on the default runtime path'); },
      doStream: async (options: any) => {
        toolNamesPerCall.push(Array.isArray(options.tools) ? options.tools.map((tool: any) => String(tool?.name ?? '')) : Object.keys(options.tools ?? {}));
        const step = streams++;
        let input: { offset: number; limit: number } | undefined;
        if (step === 0) input = { offset: 0, limit: 6000 };
        else if (step === 1) {
          const match = /nextOffset: (\d+)/.exec(JSON.stringify(options.prompt ?? ''));
          assert.ok(match, 'the first tool result exposes nextOffset to the model');
          input = { offset: Number(match![1]), limit: 6000 };
        }
        if (step === 0) firstPage = input;
        if (step === 1) secondPage = input;
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              if (step < 2) {
                const id = 'ev' + (step + 1);
                const serialized = JSON.stringify(input);
                controller.enqueue({ type: 'tool-input-start', id, toolName: 'source_evidence' });
                controller.enqueue({ type: 'tool-input-delta', id, delta: serialized });
                controller.enqueue({ type: 'tool-input-end', id });
                controller.enqueue({ type: 'tool-call', toolCallId: id, toolName: 'source_evidence', input: serialized });
                controller.enqueue({ type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } });
              } else {
                controller.enqueue({ type: 'text-start', id: '1' });
                controller.enqueue({ type: 'text-delta', id: '1', delta: judgeText });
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
    const result = await judgeWithRuntimeImpl(model, request, frame, 'fake-multipage-runtime', '', new Ledger(ledgerPath()));
    assert.equal(streams, 3, 'maxSteps=3: page one, page two via nextOffset, final JSON');
    assert.deepEqual(firstPage, { offset: 0, limit: 6000 });
    assert.deepEqual(secondPage, { offset: 6000, limit: 6000 });
    assert.equal(result.stopReason, 'completed');
    assert.equal(result.output.rationale, 'runtime multi-page evidence');
    assert.ok(toolNamesPerCall[0].includes('source_evidence'), 'runtime judge is offered source_evidence: ' + toolNamesPerCall[0].join(','));
    const trace = readFileSync(join(tracesDir(), result.traceId + '.jsonl'), 'utf8');
    assert.match(trace, /offset: 6000/, 'the second page call carries the forwarded nextOffset');
    assert.match(trace, /MULTI_PAGE_TAIL/, 'the multi-page tool result reaches the tail before final JSON');
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
