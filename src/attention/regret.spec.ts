import test from 'node:test';
import assert from 'node:assert/strict';
import { traceRequest } from './core/trace.js';
import type { LedgerEvent } from './core/types.js';

test('regret is recorded in the request trace', () => {
  const event: LedgerEvent = { kind: 'regret', at: '2026-12-14T00:00:00Z', requestId: 'r1', regret: { type: 'wrong_form', note: 'digest was enough' } };
  const lines = traceRequest([event], 'r1');
  assert.equal(lines.at(-1)?.text, 'regret wrong_form: digest was enough');
  assert.equal(traceRequest([event], 'r2').length, 0);
});
