import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inferPolicyRef, loadPolicies, policyHitStats } from './policy.js';
import type { Allocation, AttentionRequest, Frame } from './core/types.js';

const yaml = `version: 1
asOf: 2026-12-12
status: active
policies:
  - { id: P-ATTN-01, rule: "never", status: active }
  - { id: P-ATTN-03, rule: "task", status: active }
invariants: []
constitutional: []
`;

const frame = { raw: { policies: ['P-ATTN-01', 'P-ATTN-03'] } } as unknown as Frame;

function alloc(partial: Partial<Allocation>): Allocation {
  return {
    requestIds: ['r1'], disposition: 'accept', release: 'wait', execution: 'n/a',
    form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [],
    reason: 'x', decidedAt: 't', ...partial,
  };
}
const request: AttentionRequest = { id: 'r1', source: 's', summary: 'x', class: 'decide', priority: 2 };

test('loads library', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pol-'));
  const file = join(dir, 'p.yaml');
  writeFileSync(file, yaml);
  const lib = loadPolicies(file);
  assert.equal(lib.policies.length, 2);
  assert.equal(lib.status, 'active');
});

test('never boundary reject is not counted as an A_attn policy hit', () => {
  assert.equal(inferPolicyRef({ ...request, summary: 'never' }, alloc({ disposition: 'reject' }), frame), undefined);
});

test('infers absorb -> P-ATTN-02 when confirmed', () => {
  const f2 = { raw: { policies: ['P-ATTN-02'] } } as unknown as Frame;
  assert.equal(inferPolicyRef(request, alloc({ disposition: 'absorb' }), f2), 'P-ATTN-02');
});

test('infers delegate -> P-ATTN-03', () => {
  assert.equal(inferPolicyRef(request, alloc({ execution: 'delegate' }), frame), 'P-ATTN-03');
});

test('disabled policy is not inferred', () => {
  const off = { raw: { policies: [] } } as unknown as Frame;
  assert.equal(inferPolicyRef(request, alloc({ disposition: 'reject' }), off), undefined);
});
test('policyHitStats ignores invalid timestamps and keeps the latest valid date', () => {
  const ev: any[] = [
    { kind: 'policy_hit', at: 'not-a-date', policyId: 'P-ATTN-02', requestId: 'a' },
    { kind: 'policy_hit', at: '2026-12-15T01:00:00.000Z', policyId: 'P-ATTN-02', requestId: 'b' },
    { kind: 'policy_hit', at: '2026-12-15T10:00:00+08:00', policyId: 'P-ATTN-02', requestId: 'c' },
  ];
  const stats = policyHitStats(ev);
  assert.equal(stats['P-ATTN-02'].hits, 3);
  assert.equal(stats['P-ATTN-02'].lastHit, '2026-12-15T10:00:00+08:00');
});
