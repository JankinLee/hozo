import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from './ledger.js';
import { attentionContext, buildAttentionToolRegistry, similarRequests } from './tools.js';
import { agentLoop } from '../agent/loop.js';
import type { AttentionRequest, Frame } from './core/types.js';

const frame: Frame = { domain: 'work', version: 9, status: 'active', todo: [], goal: [], inScope: [{ id: 'x', text: 'x', examples: [] }], outOfScope: ['纯通知'], never: ['未 @ 我'], notManaged: [], windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep' }], priorityRules: [], raw: { oracle: { checks: ['x'] } } };

test('attention tools expose frame and similar requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-tools-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const request: AttentionRequest = { id: 'r1', source: 'ci', summary: 'CI 红了，连续 3 次', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: 't', request });
  ledger.append({ kind: 'allocation', at: 't', allocation: { requestIds: ['r1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], reason: 'signal', decidedAt: 't' } });
  const registry = buildAttentionToolRegistry({ frame, request, ledger });
  const tools = registry.toAISDKFormat();
  assert.deepEqual(Object.keys(tools).sort(), ['frame_context', 'ledger_similar', 'memory_recall', 'pack_summary']);
  const frameOut = await tools.frame_context.execute({});
  assert.match(frameOut, /work/);
  assert.match(frameOut, /09:30/);
  const similar = await tools.ledger_similar.execute({ summary: 'CI 红了' });
  assert.match(similar, /r1/);
});


test('agentLoop executes a read-only attention tool', async () => {
  const registry = buildAttentionToolRegistry({ frame });
  let calls = 0;
  const model = {
    specificationVersion: 'v2', producer: 'test', provider: 'fake', modelId: 'fake-tools', supportedUrls: {},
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
              controller.enqueue({ type: 'text-start', id: 't' });
              controller.enqueue({ type: 'text-delta', id: 't', delta: '{"ok":true}' });
              controller.enqueue({ type: 'text-end', id: 't' });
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
  const result = await agentLoop(model, registry, [{ role: 'user', content: 'go' }] as any, 'system', undefined, 'tools-test', 2, undefined, undefined, { silent: true });
  assert.equal(result.stopReason, 'completed');
  assert.match(result.text, /ok/);
  assert.ok(result.messages.some((m: any) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((c: any) => c.type === 'tool-call')));
});

test('similarRequests matches a pure-Chinese query via the shared BM25 tokenizer (ASCII behavior preserved)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-tools-zh-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const request: AttentionRequest = { id: 'zh1', source: 'chat', summary: '上线时间需要确认', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: 't', request });
  ledger.append({ kind: 'allocation', at: 't', allocation: { requestIds: ['zh1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'decide', decidedAt: 't' } });
  const zh = similarRequests('上线时间要确认吗', ledger);
  assert.equal(zh[0]?.requestId, 'zh1');
  assert.equal(zh[0]?.form, 'now');
  assert.equal(similarRequests('毫不相干', ledger).length, 0);
  // ASCII token matching that the old whitespace split supported still works.
  const ascii: AttentionRequest = { id: 'ci1', source: 'ci', summary: 'CI 红了，连续 3 次', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: 't', request: ascii });
  ledger.append({ kind: 'allocation', at: 't', allocation: { requestIds: ['ci1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], reason: 'signal', decidedAt: 't' } });
  const ci = similarRequests('CI 红了', ledger);
  assert.ok(ci.some(hit => hit.requestId === 'ci1'));
});

test('attentionContext includes frame, request and similar', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-context-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const request: AttentionRequest = { id: 'r2', source: 'ci', summary: 'CI 红了', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: 't', request });
  const ctx = attentionContext({ frame, request, ledger });
  assert.match(ctx, /FRAME work/);
  assert.match(ctx, /REQUEST r2/);
  assert.match(ctx, /SIMILAR r2/);
});

test('attention tools are a read-only allowlist', () => {
  const registry = buildAttentionToolRegistry({ frame });
  const tools = registry.toAISDKFormat();
  assert.deepEqual(Object.keys(tools).sort(), ['frame_context', 'ledger_similar', 'memory_recall', 'pack_summary']);
  assert.equal(tools.bash, undefined);
  assert.equal(tools.write_file, undefined);
  assert.equal(tools.web_fetch, undefined);
});
test('similarRequests ignores empty ledger queries', async () => {
  const registry = buildAttentionToolRegistry({ frame });
  const tools = registry.toAISDKFormat();
  const similar = await tools.ledger_similar.execute({ summary: 'nothing' });
  assert.equal(similar, '[]');
});


test('memory_recall is not registered and an already-built tool is inert when HOZO_ATTENTION_MEMORY=0', async () => {
  const saved = process.env.HOZO_ATTENTION_MEMORY;
  try {
    process.env.HOZO_ATTENTION_MEMORY = '1';
    const dir = mkdtempSync(join(tmpdir(), 'hozo-tools-memgate-'));
    const ledger = new Ledger(join(dir, 'l.jsonl'));
    const request: AttentionRequest = { id: 'r1', source: 'ci', summary: 'x', class: 'signal', priority: 1 };
    const registry = buildAttentionToolRegistry({ frame, request, ledger });
    const enabledTools = registry.toAISDKFormat();
    assert.ok(enabledTools.memory_recall, 'memory_recall exists when memory is enabled');
    process.env.HOZO_ATTENTION_MEMORY = '0';
    const out = await enabledTools.memory_recall.execute({ summary: 'x' });
    assert.equal(out, 'memory disabled');
    assert.equal(ledger.all().filter(e => e.kind === 'memory_exposure').length, 0, 'no exposure when memory is off');
    const disabledRegistry = buildAttentionToolRegistry({ frame, request, ledger });
    assert.equal(disabledRegistry.toAISDKFormat().memory_recall, undefined);
  } finally {
    if (saved === undefined) delete process.env.HOZO_ATTENTION_MEMORY; else process.env.HOZO_ATTENTION_MEMORY = saved;
  }
});
