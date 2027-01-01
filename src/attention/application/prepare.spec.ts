import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareRequest } from './prepare.js';
import type { Allocation, AttentionRequest, Frame } from '../core/types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [],
  outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {},
};

function alloc(partial: Partial<Allocation>): Allocation {
  return {
    requestIds: ['r1'], disposition: 'accept', release: 'wait', execution: 'n/a',
    form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [],
    reason: 'decide with priority>=2', decidedAt: '2026-12-12T10:00:00Z', ...partial,
  };
}

function req(partial: Partial<AttentionRequest>): AttentionRequest {
  return { id: 'r1', source: 'test', summary: '选择方案 A', class: 'decide', priority: 2, ...partial };
}

test('decision brief includes grounds, options and default', () => {
  const p = prepareRequest(req({ grounds: { analyzed: ['路径 1'], impacts: ['影响 1'], options: 2 } }), alloc({}), frame);
  assert.equal(p.kind, 'decision_brief');
  assert.match(p.content, /路径 1/);
  assert.match(p.content, /2 条/);
  assert.match(p.content, /不回复默认/);
});

test('decision brief marks missing grounds', () => {
  const p = prepareRequest(req({}), alloc({}), frame);
  assert.match(p.content, /未提供/);
});


test('prepared action carries a pack summary when the frame has a goal resource', () => {
  const frameWithGoal: Frame = { ...frame, goal: [{ id: 'g1', text: 'x', resources: { repo: process.cwd(), paths: [] } }] };
  const p = prepareRequest(req({}), alloc({}), frameWithGoal);
  assert.equal(p.pack?.goalId, 'g1');
  assert.equal(typeof p.pack?.state, 'string');
});
test('return produces return note', () => {
  const p = prepareRequest(req({}), alloc({ disposition: 'return', release: 'self_heal', reason: 'escape: analysis' }), frame);
  assert.equal(p.kind, 'return_note');
  assert.match(p.content, /打回/);
});

test('signal batch is signal-first, then summary', () => {
  const signal = prepareRequest(req({ class: 'signal', summary: 'CI 红了，连续 3 次', priority: 1 }), alloc({ form: 'batch', visibility: 'listed', reason: 'signal batched' }), frame);
  assert.equal(signal.kind, 'signal_line');
  assert.equal(signal.transform?.kind, 'progressive');
  assert.deepEqual(signal.transform?.disclosure?.withheld, ['摘要', '细节', '依据']);
  const summary = prepareRequest(req({ class: 'signal', summary: 'CI 红了，连续 3 次', priority: 1 }), alloc({ form: 'batch', visibility: 'listed', reason: 'signal batched' }), frame, 'summary');
  assert.equal(summary.kind, 'decision_brief');
  assert.equal(summary.transform?.disclosure?.level, 'summary');
  assert.equal(summary.transform?.disclosure?.next, 'detail');
  assert.deepEqual(summary.transform?.withheld, ['细节', '依据']);
  assert.deepEqual(summary.transform?.disclosure?.withheld, ['细节', '依据']);
  assert.doesNotMatch(summary.content, /已知依据/);
  const detail = prepareRequest(req({ class: 'signal', summary: 'CI 红了，连续 3 次', priority: 1 }), alloc({ form: 'batch', visibility: 'listed', reason: 'signal batched' }), frame, 'detail');
  assert.equal(detail.transform?.disclosure?.level, 'detail');
  assert.deepEqual(detail.transform?.withheld, []);
  assert.match(detail.content, /已知依据/);
});

test('absorb produces digest line', () => {
  const p = prepareRequest(req({}), alloc({ disposition: 'absorb', release: 'self_heal', reason: 'outcome absorbed' }), frame);
  assert.equal(p.kind, 'digest_line');
  assert.match(p.content, /摘要/);
});
