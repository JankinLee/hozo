import { test } from 'node:test';
import assert from 'node:assert/strict';
import { confirmedPolicyIds, effectivePolicyIds, isPolicyConfirmed, isPolicyEffective } from './policy-gate.js';
import type { Frame } from './types.js';

test('effective policy gate requires both Frame confirmation and a runtime consumer', () => {
  const frame = { raw: { policies: ['P-ATTN-01', 'P-ATTN-02', 'P-ATTN-99'] } } as unknown as Frame;
  assert.deepEqual([...confirmedPolicyIds(frame)].sort(), ['P-ATTN-01', 'P-ATTN-02', 'P-ATTN-99']);
  assert.deepEqual([...effectivePolicyIds(frame)], ['P-ATTN-02']);
  assert.equal(isPolicyConfirmed(frame, 'P-ATTN-01'), true, 'Frame confirmation alone remains visible for audit');
  assert.equal(isPolicyEffective(frame, 'P-ATTN-01'), false, 'never boundary is not an implemented policy consumer');
  assert.equal(isPolicyEffective(frame, 'P-ATTN-02'), true);
  assert.equal(isPolicyEffective(frame, 'P-ATTN-99'), false, 'unknown declared policy is not effective');
  assert.deepEqual([...effectivePolicyIds({ raw: {} } as unknown as Frame)], [], 'missing policy list = no confirmed/effective policy');
});
