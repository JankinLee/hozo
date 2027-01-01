import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyValueCostForm, attentionCost, VALUE_COST_BATCH_DEMOTE, VALUE_COST_BATCH_PROMOTE, valueDensity, valueTotal } from './attention-value.js';
import type { AttentionRequest, JudgeSnapshot } from './types.js';

const baseRequest: AttentionRequest = { id: 'r', source: 'test', summary: 'x', class: 'decide', priority: 2, kind: 'decision' };
const baseJudge: JudgeSnapshot = { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 't' };

test('c_i reflects decision burden, not priority or money', () => {
  assert.equal(attentionCost(baseRequest), 2.25);
  assert.equal(attentionCost({ ...baseRequest, class: 'signal', kind: 'task' }), 1);
  assert.equal(attentionCost({ ...baseRequest, class: 'outcome', kind: 'status' }), 0.5);
  const heavy: AttentionRequest = {
    ...baseRequest,
    irreversible: true,
    grounds: { options: 3 },
    sourceRef: { questions: [{ id: 'q1' }, { id: 'q2' }, { id: 'q3' }] },
  };
  assert.equal(attentionCost(heavy), 3.5);
  assert.equal(attentionCost({ ...baseRequest, priority: 0 }), attentionCost(baseRequest), 'priority is not attention cost');
});

test('v total is the four Charter factors; density is v total / c_i', () => {
  assert.equal(valueTotal({ disagreement: 1, monitor: 1, option: 1, risk: 1 }), 4);
  assert.equal(valueTotal({ disagreement: 2, monitor: -1, option: 0.5, risk: 0.5 }), 2, 'out-of-range values are clamped');
  assert.equal(valueDensity({ disagreement: 0.75, monitor: 0.75, option: 0.75, risk: 0.75 }, 3), 1);
  assert.equal(valueDensity({ disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, attentionCost(baseRequest)), 0.489);
});

test('value/cost only adjusts batch<->defer and records its thresholds', () => {
  const high: JudgeSnapshot = { ...baseJudge, v: { disagreement: 1, monitor: 1, option: 1, risk: 1 }, form: 'defer' };
  const highOut = applyValueCostForm(high, baseRequest);
  assert.equal(highOut.form, 'batch');
  assert.equal(highOut.adjusted, 'defer_to_batch');
  assert.ok(highOut.density >= VALUE_COST_BATCH_PROMOTE);
  const low: JudgeSnapshot = { ...baseJudge, v: { disagreement: 0.05, monitor: 0.05, option: 0.05, risk: 0.05 }, form: 'batch' };
  const lowOut = applyValueCostForm(low, baseRequest);
  assert.equal(lowOut.form, 'defer');
  assert.equal(lowOut.adjusted, 'batch_to_defer');
  assert.ok(lowOut.density < VALUE_COST_BATCH_DEMOTE);
  for (const form of ['now', 'batch', 'defer'] as const) {
    const neutral = applyValueCostForm({ ...baseJudge, form }, baseRequest);
    assert.equal(neutral.form, form, 'batch/defer thresholds do not invent now and do not remove it');
    assert.equal(neutral.adjusted, undefined);
  }
});
