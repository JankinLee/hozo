import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from './ledger.js';

test('appends and reads events', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-attn-'));
  const file = join(dir, 'ledger.jsonl');
  const ledger = new Ledger(file);
  ledger.append({ kind: 'request_received', at: '2026-12-11T10:00:00+08:00', request: { id: 'r1', source: 'test', summary: 'x', class: 'decide', priority: 2 } });
  ledger.append({ kind: 'allocation', at: '2026-12-11T10:00:01+08:00', allocation: { requestIds: ['r1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'test', decidedAt: '2026-12-11T10:00:01+08:00' } });
  const events = ledger.all();
  assert.equal(events.length, 2);
  assert.equal(readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 2);
});

test('skips malformed lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-attn-'));
  const file = join(dir, 'ledger.jsonl');
  const ledger = new Ledger(file);
  ledger.append({ kind: 'defer', at: 'x', requestId: 'r1' });
  appendFileSync(file, 'not-json\n');
  assert.equal(ledger.all().length, 1);
  assert.equal(ledger.warnings.length, 1);
});
