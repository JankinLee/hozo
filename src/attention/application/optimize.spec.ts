import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { startOptimization, verifyOptimization, readOptimization } from './optimize.js';
import type { Frame, AttentionRequest } from '../core/types.js';

test('optimization captures before/after and deltas', () => {
  const prev = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-opt-'));
  try {
    const ledger = new Ledger(join(process.env.HOZO_ATTENTION_DIR!, 'ledger.jsonl'));
    const frame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const now = new Date('2026-12-14T12:00:00Z');
    const rec = startOptimization({ events: ledger.all(), frame, rule: 'budget', change: 'deep 6 → 4', days: 7, now });
    assert.equal(rec.status, 'baseline');
    assert.equal(rec.before.received, 0);
    const request: AttentionRequest = { id: 'r1', source: 'test', summary: 'x', class: 'decide', priority: 2 };
    ledger.append({ kind: 'request_received', at: '2026-12-14T11:55:00Z', request });
    ledger.append({ kind: 'delivery', at: '2026-12-14T11:56:00Z', requestId: 'r1', form: 'now' });
    const out = verifyOptimization(rec.id, { events: ledger.all(), frame, now });
    assert.equal(out.status, 'verified');
    assert.equal(out.days, 7);
    assert.equal(out.after?.received, 1);
    assert.equal(out.after?.delivered, 1);
    assert.equal(out.delta?.delivered, 1);
    assert.equal(readOptimization(rec.id).after?.delivered, 1);
    assert.equal(readOptimization(rec.id).days, 7);
    assert.deepEqual(readOptimization(rec.id).before, rec.before);
    assert.throws(() => verifyOptimization('missing-opt', { events: ledger.all(), frame, now }), /optimization not found/);
  } finally {
    if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev;
  }
});

test('optimization start rejects non-finite days', () => {
  const prev = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-opt-days-'));
  try {
    const frame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    assert.throws(() => startOptimization({ events: [], frame, rule: 'r', change: 'c', days: Number.NaN }), /days must be a finite/);
    assert.throws(() => startOptimization({ events: [], frame, rule: 'r', change: 'c', days: 0 }), /days must be a finite/);
  } finally {
    if (prev === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prev;
  }
});
