import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { confirmL2, denyL2, proposeL2 } from './l2.js';
import type { PreparedAction } from '../core/types.js';

const prepared: PreparedAction = { requestId: 'r1', kind: 'decision_brief', content: 'draft', createdAt: '2026-12-13T00:00:00Z' };

test('propose and confirm executes dry-run once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-l2-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const p = proposeL2('r1', prepared, 'send_message', { to: 'chat', text: 'hi' }, ledger);
  assert.equal(p.status, 'proposed');
  assert.ok(p.token);

  const c = confirmL2(p.token!, ledger, { workspace: dir });
  assert.equal(c.status, 'executed');
  assert.ok(c.path && existsSync(c.path));
  const action = ledger.all().find(e => e.kind === 'action');
  assert.equal(action && action.kind === 'action' ? action.action.dryRun : false, true);

  const again = confirmL2(p.token!, ledger, { workspace: dir });
  assert.equal(again.status, 'denied');
});

test('deny blocks confirm', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-l2-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const p = proposeL2('r1', prepared, 'send_message', {}, ledger);
  assert.equal(denyL2(p.token!, ledger).status, 'denied');
  assert.equal(confirmL2(p.token!, ledger, { workspace: dir }).status, 'denied');
});

test('expired token is denied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-l2-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const p = proposeL2('r1', prepared, 'send_message', {}, ledger, { ttlMinutes: -1 });
  assert.equal(confirmL2(p.token!, ledger, { workspace: dir }).status, 'denied');
});

test('unsupported action is invalid', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-l2-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  assert.equal(proposeL2('r1', prepared, 'run_command', {}, ledger).status, 'invalid');
});
