import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyEscapes as applyEscapesImpl, detectEscapes } from './core/escape.js';
import { EMPTY_AUTONOMY_CALIBRATION } from './core/types.js';
const applyEscapes = (request: any, allocation: any, hits: any, frame?: any) => applyEscapesImpl(request, allocation, hits, frame, EMPTY_AUTONOMY_CALIBRATION);
import type { Allocation, AttentionRequest, Frame } from './core/types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [],
  outOfScope: ['纯通知'], never: ['未 @ 我 的群消息'], notManaged: [],
  windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep' }],
  priorityRules: [], raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-06'] }, autonomy: { level: 2 },
};

function req(partial: Partial<AttentionRequest>): AttentionRequest {
  return { id: 'r1', source: 'test', summary: 'x', class: 'decide', priority: 2, ...partial };
}

const allocation: Allocation = {
  requestIds: ['r1'], disposition: 'accept', release: 'wait', execution: 'n/a',
  form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [],
  reason: 'base', decidedAt: '2026-12-12T10:00:00Z',
};

test('task escape detected', () => {
  const hits = detectEscapes(req({ summary: '帮我截图 Langfuse 页面', kind: 'task' }), frame);
  assert.ok(hits.some(h => h.type === 'task'));
});

test('attribution escape detected', () => {
  const hits = detectEscapes(req({ summary: '构建失败', class: 'signal', priority: 2, kind: 'error' }), frame);
  assert.ok(hits.some(h => h.type === 'attribution'));
});

test('irreversible without scope -> boundary', () => {
  const hits = detectEscapes(req({ summary: '线上迁移', irreversible: true }), frame);
  assert.ok(hits.some(h => h.type === 'boundary'));
});

test('outcome with verification words has no escapes', () => {
  const hits = detectEscapes(req({ summary: '已下载并验证通过，是否需要确认？'.repeat(20), class: 'outcome' }), frame);
  assert.equal(hits.length, 0);
});

test('agent output has no escapes even when long', () => {
  const hits = detectEscapes(req({ summary: 'x'.repeat(300), class: 'decide', provenance: 'agent_output' }), frame);
  assert.equal(hits.length, 0);
});

test('long outcome is not an analysis escape', () => {
  const hits = detectEscapes(req({ summary: 'x'.repeat(300), class: 'outcome' }), frame);
  assert.equal(hits.some(h => h.type === 'analysis'), false);
});

test('long decision is an analysis escape', () => {
  const hits = detectEscapes(req({ summary: 'x'.repeat(300), class: 'decide' }), frame);
  assert.ok(hits.some(h => h.type === 'analysis'));
});

test('clean request has no hits', () => {
  const hits = detectEscapes(req({ summary: '选择方案 A' }), frame);
  assert.equal(hits.length, 0);
});

test('task escape returns to agent, irreversible does not', () => {
  const task = req({ summary: '帮我截图', kind: 'task' });
  const applied = applyEscapes(task, allocation, detectEscapes(task, frame), frame);
  assert.equal(applied.disposition, 'accept');
  assert.equal(applied.execution, 'delegate');
  assert.equal(applied.release, 'self_heal');

  const risky = req({ summary: '线上迁移', irreversible: true });
  const guarded = applyEscapes(risky, allocation, detectEscapes(risky, frame), frame);
  assert.equal(guarded.disposition, 'accept');
  assert.equal(guarded.form, 'now');
});

test('all seven escape fixtures are detected', () => {
  const cases = JSON.parse(readFileSync(new URL('./fixtures/escape-cases.json', import.meta.url), 'utf8')) as Array<{ name: string; expected: string; request: AttentionRequest }>;
  assert.equal(cases.length, 7);
  for (const c of cases) {
    const hits = detectEscapes({ ...req({}), ...c.request }, frame);
    assert.ok(hits.some(h => h.type === c.expected), c.name + ' should emit ' + c.expected + ', got ' + hits.map(h => h.type).join(','));
  }
});

test('status escape is absorbed and outOfScope is not overridden by escape guard', () => {
  const status = req({ summary: '每 5 分钟同步状态：进度 50%', class: 'signal', kind: 'status' });
  const hits = detectEscapes(status, frame);
  assert.ok(hits.some(h => h.type === 'status'));
  const applied = applyEscapes(status, allocation, hits, frame);
  assert.equal(applied.disposition, 'absorb');
  const out = req({ summary: '请帮我截图这个纯通知', class: 'signal', priority: 2 });
  assert.deepEqual(detectEscapes(out, frame), []);
});
test('escapes need their confirmed policy: no matching policy means no autonomous change', () => {
  const noPolicies: Frame = { ...frame, raw: {} };
  const task = req({ summary: '帮我截图', kind: 'task' });
  const blockedTask = applyEscapes(task, allocation, detectEscapes(task, noPolicies), noPolicies);
  assert.equal(blockedTask.disposition, allocation.disposition);
  assert.equal(blockedTask.autonomy?.allowed, false);
  const status = req({ summary: '每 5 分钟同步状态：进度 50%', class: 'signal', kind: 'status' });
  assert.equal(applyEscapes(status, allocation, detectEscapes(status, noPolicies), noPolicies).disposition, allocation.disposition);
  const longDecision = req({ summary: 'x'.repeat(300) });
  assert.equal(applyEscapes(longDecision, allocation, detectEscapes(longDecision, noPolicies), noPolicies).disposition, allocation.disposition);
});


test('calibration hold withholds escape self_heal and marks calibration', () => {
  const task = req({ summary: '帮我截图', kind: 'task' });
  const held = applyEscapesImpl(task, allocation, detectEscapes(task, frame), frame, { held: [{ capability: 'self_heal', memoryId: 'mem_hold', reason: 'test' }] });
  assert.equal(held.disposition, 'accept');
  assert.equal(held.autonomy?.allowed, false);
  assert.deepEqual(held.calibration?.held, ['self_heal']);
  assert.ok(held.calibration?.memoryIds.includes('mem_hold'));
  assert.match(held.reason, /calibration hold \(mem_hold\)/);
});
