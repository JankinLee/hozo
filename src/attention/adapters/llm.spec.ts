import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateAttentionText } from './llm.js';
import { tracesDir, usagePath } from '../infrastructure/home.js';

test('attention llm writes trace and usage under the data root', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-llm-'));
  const previous = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const model = {
      specificationVersion: 'v2',
      provider: 'test',
      modelId: 'mock-model',
      supportedUrls: {},
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'hello' }],
        finishReason: 'stop',
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
        warnings: [],
      }),
    } as any;
    const text = await generateAttentionText({ model, modelId: 'mock-model', prompt: 'x', kind: 'judge', requestId: 'r1' });
    assert.equal(text, 'hello');
    assert.ok(existsSync(tracesDir()));
    assert.ok(readdirSync(tracesDir()).length > 0);
    assert.ok(existsSync(usagePath()));
    assert.match(readFileSync(usagePath(), 'utf8'), /mock-model/);
  } finally {
    if (previous === undefined) delete process.env.HOZO_ATTENTION_DIR;
    else process.env.HOZO_ATTENTION_DIR = previous;
  }
});
