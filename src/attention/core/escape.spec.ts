import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { detectEscapes } from './escape.js';
import type { AttentionRequest, Frame } from './types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [],
  outOfScope: ['纯通知'], never: ['未 @ 我 的群消息'], notManaged: [],
  windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep' }],
  priorityRules: [], raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-06'] }, autonomy: { level: 2 },
};
function req(partial: Partial<AttentionRequest>): AttentionRequest {
  return { id: 'r1', source: 'test', summary: 'x', class: 'decide', priority: 2, ...partial };
}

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
test('status escape is detected and outOfScope suppresses escape detection', () => {
  const status = req({ summary: '每 5 分钟同步状态：进度 50%', class: 'signal', kind: 'status' });
  const hits = detectEscapes(status, frame);
  assert.ok(hits.some(h => h.type === 'status'));
  assert.equal(hits.find(h => h.type === 'status')?.reason, '状态同步型请求：无需关注，不单独打扰');
  const out = req({ summary: '请帮我截图这个纯通知', class: 'signal', priority: 2 });
  assert.deepEqual(detectEscapes(out, frame), []);
});
test('all seven escape fixtures are detected', () => {
  const cases = JSON.parse(readFileSync(new URL('./fixtures/escape-cases.json', import.meta.url), 'utf8')) as Array<{ name: string; expected: string; request: AttentionRequest }>;
  assert.equal(cases.length, 7);
  for (const c of cases) {
    const hits = detectEscapes({ ...req({}), ...c.request }, frame);
    assert.ok(hits.some(h => h.type === c.expected), c.name + ' should emit ' + c.expected + ', got ' + hits.map(h => h.type).join(','));
  }
});
