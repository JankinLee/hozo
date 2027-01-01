import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { appendJudgeSpan, classifyJudgeError, cutHashFor, readJudgeSpans, summarizeJudgeSpans } from './spans.js';
import type { AttentionRequest, Frame } from '../core/types.js';

test('classifyJudgeError separates auth/timeout/schema', () => {
  assert.equal(classifyJudgeError('401 invalid api key'), 'auth');
  assert.equal(classifyJudgeError('request timeout'), 'timeout');
  assert.equal(classifyJudgeError('invalid JSON output'), 'schema');
  assert.equal(classifyJudgeError('boom'), 'unknown');
});

test('judge spans are appended and read back', () => {
  const prev = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-span-'));
  try {
    const request: AttentionRequest = { id: 'r1', source: 'test', summary: '选择方案', class: 'decide', priority: 2 };
    const frame: Frame = { domain: 'work', version: 8, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const span = { at: '2026-12-14T00:00:00Z', requestId: 'r1', stage: 'judge' as const, engine: 'direct' as const, provider: 'deepseek', modelId: 'deepseek-flash', classification: 'decide', form: 'now', confidence: 0.8, latencyMs: 12, inputTokens: 3, outputTokens: 2, cost: 0.0001, cutHash: cutHashFor(request, frame) };
    appendJudgeSpan(span);
    assert.deepEqual(readJudgeSpans(1), [span]);
    assert.equal(cutHashFor({ ...request, id: 'r2' }, frame), span.cutHash);
    assert.notEqual(cutHashFor({ ...request, summary: '别的' }, frame), span.cutHash);
    assert.equal(summarizeJudgeSpans([span]).total, 1);
    assert.equal(summarizeJudgeSpans([span]).p50Latency, 12);
    const bad = { ...span, at: '2026-12-14T00:01:00Z', latencyMs: 7, cost: 0, error: 'timeout 30s', errorKind: 'timeout' as const };
    const summary = summarizeJudgeSpans([span, bad]);
    assert.equal(summary.errors, 1);
    assert.equal(summary.total, 2);
    assert.equal(summary.costTrend.length, 2);
    assert.ok(summary.errorRate > 0);
    assert.equal(summary.errorKinds.timeout, 1);
    assert.equal(summary.recentErrorRate, 0.5);
    assert.equal(summary.priorErrorRate, 0);
    assert.equal(summary.errorRateDelta, 0.5);
  } finally {
    if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev;
  }
});

test('cut stability baseline sees five identical rule cuts as stable', () => {
  const base = { at: '2026-12-14T00:00:00Z', requestId: 'r1', stage: 'judge' as const, engine: 'rule' as const, provider: 'rule', modelId: 'rule', classification: 'decide' as const, form: 'now' as const, confidence: 1, latencyMs: 0, inputTokens: 0, outputTokens: 0, cost: 0, cutHash: 'cut-stable-1' };
  const stable = Array.from({ length: 5 }, (_, i) => ({ ...base, at: '2026-12-14T00:0' + i + ':00Z' }));
  const summary = summarizeJudgeSpans(stable);
  assert.equal(summary.cutGroups, 1);
  assert.equal(summary.stableGroups, 1);
  assert.equal(summary.stabilityRate, 1);
  assert.equal(summary.unstableGroups, 0);
  const unstable = summarizeJudgeSpans([...stable.slice(0, 4), { ...stable[4], classification: 'defer' as const, form: 'later' as const }]);
  assert.equal(unstable.cutGroups, 1);
  assert.equal(unstable.unstableGroups, 1);
  assert.equal(unstable.stabilityRate, 0);
});
