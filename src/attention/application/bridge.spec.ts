import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderBridge } from './bridge.js';
import type { Allocation, AttentionRequest } from '../core/types.js';

const request: AttentionRequest = { id: 'r1', source: 'test', summary: 'W10-04 验收', class: 'decide', priority: 2 };

function alloc(partial: Partial<Allocation>): Allocation {
  return {
    requestIds: ['r1'], disposition: 'accept', release: 'wait', execution: 'n/a',
    form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [],
    reason: 'base', decidedAt: '2026-12-12T10:00:00Z', ...partial,
  };
}

test('renders six core lines without fabricating an authority', () => {
  const text = renderBridge(request, alloc({}));
  assert.match(text, /【实现层】/);
  assert.match(text, /【设计层】/);
  assert.match(text, /【性质\/权限】未判定 → 未判定/);
  assert.match(text, /【依据】/);
  assert.match(text, /【落账】处置=accept；放行=wait；投放=now；visibility=surfaced/);
  assert.doesNotMatch(text, /【默认】/);
  assert.match(text, /【证据】/);
  assert.equal(text.split('\n').length, 6);
  assert.doesNotMatch(text, /纯实现/);
  assert.doesNotMatch(text, /我可自决/);
});

test('derives authority from allocation.autonomy: allowed true is 已授权自决 + capability', () => {
  const text = renderBridge(request, alloc({ autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } }));
  assert.match(text, /【性质\/权限】未判定 → 已授权自决（low_risk_decide）/);
});

test('derives authority from allocation.autonomy: allowed false is 未获授权需人处理 + capability', () => {
  const text = renderBridge(request, alloc({ autonomy: { level: 2, capability: 'low_risk_decide', allowed: false } }));
  assert.match(text, /【性质\/权限】未判定 → 未获授权需人处理（low_risk_decide）/);
  assert.doesNotMatch(text, /我可自决/);
});

test('keeps truthful provided nature/authority but refuses a self-decide claim against a denied audit', () => {
  const allowed = renderBridge(request, alloc({ autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } }), {
    nature: '策略 P-ATTN-02 应用', authority: '已授权自决（low_risk_decide）',
  });
  assert.match(allowed, /【性质\/权限】策略 P-ATTN-02 应用 → 已授权自决（low_risk_decide）/);
  const denied = renderBridge(request, alloc({ autonomy: { level: 2, capability: 'low_risk_decide', allowed: false } }), {
    nature: '策略应用', authority: '我可自决',
  });
  assert.match(denied, /【性质\/权限】策略应用 → 未获授权需人处理（low_risk_decide）/);
  assert.doesNotMatch(denied, /我可自决/);
  // With no recorded audit the caller-supplied strings are still shown as given.
  const legacy = renderBridge(request, alloc({}), { nature: '新策略', authority: '需你' });
  assert.match(legacy, /【性质\/权限】新策略 → 需你/);
});

test('multiline summary stays one implementation line', () => {
  const text = renderBridge({ ...request, summary: 'line1\nline2' }, alloc({}));
  assert.equal(text.split('\n').length, 6);
  assert.match(text, /【实现层】line1 line2/);
});

test('adds a reentry pointer when provided', () => {
  const text = renderBridge(request, alloc({}), { reentry: 'defer@t1 · resurface@t2' });
  assert.match(text, /【再入】defer@t1/);
  assert.equal(text.split('\n').length, 7);
});
test('adds execution / merge / self-check conditionals and readable reason', () => {
  const text = renderBridge(request, alloc({ execution: 'human', reason: 'policy P-ATTN-02 not confirmed: present for human', mergedFrom: ['r0'], requestIds: ['r0', 'r1'] }), {
    escapes: [{ type: 'task', reason: 'x' }],
  });
  assert.match(text, /【执行】human/);
  assert.match(text, /策略 P-ATTN-02 未在帧中确认，交你判断/);
  assert.doesNotMatch(text, /present for human/);
  assert.match(text, /【合并】并入 r0,r1/);
  assert.match(text, /【自检】task/);
});

test('no-attention outcome is a recorded allocation: no 默认, visibility and non-delivery are explicit', () => {
  const absorbed = alloc({
    disposition: 'accept', release: 'n/a', execution: 'n/a', form: 'defer', visibility: 'absorbed',
    autonomy: { level: 3, capability: 'low_risk_decide', allowed: true }, reason: 'low-risk outcome: local record',
  });
  const text = renderBridge({ ...request, class: 'outcome' }, absorbed);
  assert.match(text, /【落账】处置=accept；放行=n\/a；投放=不投放（无需关注）；visibility=不投放/);
  assert.match(text, /已授权自决（low_risk_decide）/);
  assert.doesNotMatch(text, /【默认】/);
  assert.doesNotMatch(text, /投放=defer/);
});

test('listed digest keeps its form but shows visibility; accepted tasks keep wait/now semantics', () => {
  const listed = renderBridge(request, alloc({ form: 'batch', visibility: 'listed' }));
  assert.match(listed, /【落账】处置=accept；放行=wait；投放=batch；visibility=listed/);
  const accepted = renderBridge(request, alloc({ disposition: 'accept', form: 'now', visibility: 'surfaced' }));
  assert.match(accepted, /【落账】处置=accept；放行=wait；投放=now；visibility=surfaced/);
});

test('legacy absorbed outcome with recorded self_heal still shows no delivery (visibility wins over form)', () => {
  const legacy = alloc({
    disposition: 'absorb', release: 'self_heal', execution: 'n/a', form: 'defer', visibility: 'absorbed',
    autonomy: { level: 3, capability: 'low_risk_decide', allowed: true }, reason: 'outcome absorbed',
  });
  const text = renderBridge({ ...request, class: 'outcome' }, legacy);
  assert.match(text, /【落账】处置=历史记录（不投放）；放行=n\/a（旧记录字段 self_heal，非授权能力）；投放=不投放（历史记录）；visibility=不投放/);
  assert.doesNotMatch(text, /放行=self_heal；/);
  assert.doesNotMatch(text, /投放=defer/);
});

test('legacy outcome-absorb records without autonomy still get the legacy release note (dev ledger shape)', () => {
  const legacy = alloc({
    disposition: 'absorb', release: 'self_heal', execution: 'n/a', form: 'defer', visibility: 'absorbed',
    reason: 'outcome absorbed | DSH burst coalesce',
  });
  const text = renderBridge({ ...request, class: 'outcome' }, legacy);
  assert.match(text, /【落账】处置=历史记录（不投放）；放行=n\/a（旧记录字段 self_heal，非授权能力）；投放=不投放（历史记录）；visibility=不投放/);
  assert.match(text, /【性质\/权限】未判定 → 未判定/);
  assert.doesNotMatch(text, /放行=self_heal；/);
});
