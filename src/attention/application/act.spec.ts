import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { DEFAULT_ACT_POLICY, classifyAction, executeDraft, isAllowed } from './act.js';
import type { PreparedAction } from '../core/types.js';

const prepared: PreparedAction = { requestId: 'r1', kind: 'decision_brief', content: 'draft', createdAt: '2026-12-13T00:00:00Z' };

test('classifies levels', () => {
  assert.equal(classifyAction('write_draft'), 'L1');
  assert.equal(classifyAction('send_message'), 'L2');
  assert.equal(classifyAction('run_command'), 'L2');
  assert.equal(classifyAction('delete_file'), 'L3');
  assert.equal(classifyAction('unknown'), 'L3');
});

test('default policy allows only L1', () => {
  assert.equal(isAllowed('L1', DEFAULT_ACT_POLICY), true);
  assert.equal(isAllowed('L2', DEFAULT_ACT_POLICY), false);
  assert.equal(isAllowed('L3', DEFAULT_ACT_POLICY), false);
});

test('executeDraft writes inside workspace and logs executed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-act-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const result = executeDraft('r1', prepared, { allowed: ['L1'], workspace: dir }, ledger);
  assert.equal(result.status, 'executed');
  assert.ok(result.path && existsSync(result.path));
  assert.equal(ledger.all().filter(e => e.kind === 'action').length, 1);
});

test('executeDraft denies when L1 not allowed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-act-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const result = executeDraft('r1', prepared, { allowed: [], workspace: dir }, ledger);
  assert.equal(result.status, 'denied');
  const action = ledger.all().find(e => e.kind === 'action');
  assert.equal(action && action.kind === 'action' ? action.action.status : '', 'denied');
});
