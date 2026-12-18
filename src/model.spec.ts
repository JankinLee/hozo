import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAttentionStageConfig } from './model.js';
import type { HozoConfig } from './config/schema.js';

test('attention stage config overrides the global model per stage', () => {
  const cfg = {
    model: { provider: 'deepseek', name: 'deepseek-flash', baseURL: 'https://api.deepseek.com', apiKey: '${DEEPSEEK_API_KEY}', thinking: true, reasoningEffort: 'high', contextWindow: 1000000 },
    attention: { judge: { provider: 'openai', name: 'gpt-5' }, prepare: { name: 'deepseek-v4-pro' } },
  } as HozoConfig;
  const judge = resolveAttentionStageConfig(cfg, 'judge');
  assert.equal(judge.provider, 'openai');
  assert.equal(judge.name, 'gpt-5');
  assert.equal(judge.baseURL, undefined);
  assert.equal(judge.apiKey, '');
  const prepare = resolveAttentionStageConfig(cfg, 'prepare');
  assert.equal(prepare.provider, 'deepseek');
  assert.equal(prepare.name, 'deepseek-v4-pro');
});
