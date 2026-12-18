import test from 'node:test';
import assert from 'node:assert/strict';
import { assertTransformProposal, planTransform, TransformProposalSchema } from './transform.js';
import { prepareRequest } from './prepare.js';
import type { Allocation, AttentionRequest } from './core/types.js';

function alloc(partial: Partial<Allocation>): Allocation {
  return { requestIds: ['r1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'decide', decidedAt: 't', ...partial };
}
const request: AttentionRequest = { id: 'r1', source: 'test', summary: 'x', class: 'signal', priority: 1 };

test('absorb is a transform', () => {
  const t = planTransform(request, alloc({ disposition: 'absorb', visibility: 'absorbed', reason: 'outcome' }));
  assert.equal(t?.kind, 'absorb');
  assert.deepEqual(t?.withheld, []);
  const p = prepareRequest(request, alloc({ disposition: 'absorb', visibility: 'absorbed', reason: 'outcome' }), { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} } as any);
  assert.ok(!p.content.includes('withheld'));
  assert.equal(p.transform?.withheld?.includes('outcome'), false);
});

test('N:1 merge is a transform', () => {
  const t = planTransform(request, alloc({ requestIds: ['r0', 'r1'], mergedFrom: ['r0'], form: 'batch', visibility: 'listed' }));
  assert.equal(t?.kind, 'merge');
  assert.deepEqual(t?.mergedFrom, ['r0']);
});

test('defer is a transform with window', () => {
  const t = planTransform(request, alloc({ form: 'defer', visibility: 'listed', windowId: 'w1', reason: 'quiet' }));
  assert.equal(t?.kind, 'defer');
  assert.equal(t?.windowId, 'w1');
});

test('signal batched is progressive disclosure', () => {
  const t = planTransform(request, alloc({ form: 'batch', visibility: 'listed', reason: 'signal batched' }));
  assert.equal(t?.kind, 'progressive');
  assert.equal(t?.disclosure?.level, 'signal');
  assert.equal(t?.disclosure?.next, 'summary');
});

test('reject is not mislabeled absorb and preconditions reject invalid plans', () => {
  const rejected = alloc({ disposition: 'reject', visibility: 'absorbed', form: 'defer', reason: 'matches never' });
  assert.equal(planTransform(request, rejected), null);
  assert.throws(() => assertTransformProposal({ kind: 'absorb', reason: 'x', withheld: [] }, request, rejected), /no transform for reject allocation/);
  assert.throws(() => assertTransformProposal({ kind: 'absorb', reason: 'x', withheld: [] }, request, alloc({ disposition: 'accept', form: 'now' })), /absorb against allocation/);
  assert.throws(() => assertTransformProposal({ kind: 'defer', reason: 'x', withheld: [], disclosure: undefined } as any, request, alloc({ form: 'now' })), /defer against allocation/);
  assert.throws(() => assertTransformProposal({ kind: 'merge', reason: 'x', withheld: [] }, request, alloc({})), /merge without merged request/);
  assert.throws(() => assertTransformProposal({ kind: 'progressive', reason: 'x', withheld: [], disclosure: { level: 'signal', next: 'summary' } }, { ...request, class: 'decide' }, alloc({ form: 'batch' })), /progressive against request/);
  assert.throws(() => assertTransformProposal({ kind: 'defer', reason: 'x', withheld: [] }, request, rejected), /no transform for reject allocation/);
  assert.throws(() => assertTransformProposal({ kind: 'progressive', reason: 'x', withheld: [], disclosure: { level: 'signal', next: 'summary' } }, request, alloc({ disposition: 'absorb', form: 'batch', visibility: 'listed' })), /progressive against request/);
  assert.throws(() => assertTransformProposal({ kind: 'progressive', reason: 'x', withheld: [], disclosure: { level: 'signal', next: 'summary' } }, request, alloc({ form: 'batch', requestIds: ['r0', 'r1'], mergedFrom: ['r0'] })), /progressive against request/);
});

test('progressive proposal requires signal disclosure', () => {
  assert.throws(() => TransformProposalSchema.parse({ kind: 'progressive', reason: 'x', withheld: [] }), /progressive requires disclosure/);
});
