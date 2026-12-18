import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from './ledger.js';
import { loadFrame } from './frame.js';
import { buildDistinction } from './core/distinction.js';
import { inferActionRegrets, proposeLearningChanges } from './learning.js';
import type { Allocation, AttentionRequest, LedgerEvent } from './core/types.js';

const root = resolve('.');
const frame = [
  '# e2e frame',
  '',
  '```yaml',
  'domain: work',
  'version: 1',
  'status: active',
  'todo: []',
  'goal:',
  '  - { id: g1, text: "e2e goal", doneWhen: "e2e done" }',
  'outOfScope: []',
  'never: ["never-match"]',
  'windows:',
  '  - { id: w1, start: "09:30", end: "11:00", depth: deep }',
  'priorityRules: []',
  'budget: { deepPerDay: 6, glancePerDay: 20, interruptionsPerHour: 3 }',
  'autonomy: { level: 2 }',
  '```',
].join('\n');

test('CLI e2e: ingest -> inbox -> act -> digest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-e2e-'));
  const framePath = join(dir, 'frame.md');
  const requestPath = join(dir, 'request.json');
  const ledgerPath = join(dir, 'ledger.jsonl');
  writeFileSync(framePath, frame);
  writeFileSync(requestPath, JSON.stringify({ id: 'e2e-1', source: 'test', summary: '选择方案 A', class: 'decide', priority: 2, grounds: { analyzed: ['A'], impacts: ['B'], options: 1 } }));

  const env = { ...process.env, HOZO_LEDGER: ledgerPath, HOZO_FRAME: framePath };
  const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...args], { cwd: root, env, encoding: 'utf8' });

  const ingest = run('ingest', '--file', requestPath);
  assert.match(ingest, /"disposition": "accept"/);
  const inbox = run('inbox');
  assert.match(inbox, /【实现层】/);
  const act = run('act', '--id', 'e2e-1');
  assert.match(act, /act e2e-1/);
  const digest = run('digest');
  assert.match(digest, /allocations: 1/);
  assert.match(digest, /prepared: 0/);
});

test('CLI bridge uses latest allocation and persisted escapes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-bridge-'));
  const framePath = join(dir, 'frame.md');
  writeFileSync(framePath, frame);
  const ledgerPath = join(dir, 'ledger.jsonl');
  const ledger = new Ledger(ledgerPath);
  const request: AttentionRequest = { id: 'b1', source: 'test', summary: 'no-escape words', class: 'signal', priority: 1 };
  const frameObj = loadFrame(framePath);
  ledger.append({ kind: 'request_received', at: 't0', request });
  const base: Allocation = { requestIds: ['b1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'first', revision: 1, decidedAt: 't1' };
  const d1 = buildDistinction(request, frameObj, base, 'rule');
  ledger.append({ kind: 'allocation', at: 't1', allocation: base });
  ledger.append({ kind: 'distinction', at: 't1', distinction: d1 });
  const second: Allocation = { ...base, form: 'batch', visibility: 'listed', reason: 'second', revision: 2, decidedAt: 't2' };
  const d2 = buildDistinction(request, frameObj, second, 'rule');
  ledger.append({ kind: 'allocation', at: 't2', allocation: second });
  ledger.append({ kind: 'distinction', at: 't2', distinction: d2 });
  ledger.append({ kind: 'escapes', at: 't2', requestId: 'b1', hits: [{ type: 'task', reason: 'persisted hit' }] });
  const out = execFileSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', 'bridge', '--id', 'b1'], { cwd: root, env: { ...process.env, HOZO_LEDGER: ledgerPath, HOZO_FRAME: framePath }, encoding: 'utf8' });
  assert.match(out, /投放=batch/);
  assert.match(out, /【自检】task/);
});

test('CLI inbox ignores superseded allocations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-inbox-'));
  const framePath = join(dir, 'frame.md');
  writeFileSync(framePath, frame);
  const ledgerPath = join(dir, 'ledger.jsonl');
  const ledger = new Ledger(ledgerPath);
  const request: AttentionRequest = { id: 'b2', source: 'test', summary: 'x', class: 'decide', priority: 2 };
  const frameObj = loadFrame(framePath);
  ledger.append({ kind: 'request_received', at: 't0', request });
  const base: Allocation = { requestIds: ['b2'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'first', revision: 1, decidedAt: 't1' };
  ledger.append({ kind: 'allocation', at: 't1', allocation: base });
  ledger.append({ kind: 'distinction', at: 't1', distinction: buildDistinction(request, frameObj, base, 'rule') });
  const second: Allocation = { ...base, disposition: 'return', release: 'self_heal', reason: 'second', revision: 2, decidedAt: 't2' };
  ledger.append({ kind: 'allocation', at: 't2', allocation: second });
  ledger.append({ kind: 'distinction', at: 't2', distinction: buildDistinction(request, frameObj, second, 'rule') });
  const out = execFileSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', 'inbox'], { cwd: root, env: { ...process.env, HOZO_LEDGER: ledgerPath, HOZO_FRAME: framePath }, encoding: 'utf8' });
  assert.match(out, /\(empty\)/);
  assert.doesNotMatch(out, /【实现层】/);
});

test('CLI learning apply stores expiresAt from the predeclared evaluation window; revoke is explicit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-learning-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  writeFileSync(framePath, frame);
  const ledger = new Ledger(ledgerPath);
  const req: AttentionRequest = { id: 'cli-learn-1', source: 'cli-learn-src', summary: '旧', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: '2026-12-13T00:00:00Z', request: req });
  ledger.append({ kind: 'allocation', at: '2026-12-13T00:00:00Z', allocation: { requestIds: ['cli-learn-1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: '2026-12-13T00:00:00Z' } });
  ledger.append({ kind: 'ignore', at: '2026-12-13T00:01:00Z', requestId: 'cli-learn-1' });
  const proposal = proposeLearningChanges(inferActionRegrets(ledger.all())).find(p => p.target === 'cutJ' && p.type === 'should_not_show');
  assert.ok(proposal);
  const env = { ...process.env, HOZO_ATTENTION_DIR: dir, HOZO_LEDGER: ledgerPath, HOZO_FRAME: framePath };
  const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...args], { cwd: root, env, encoding: 'utf8' });
  const out = run('learning', 'apply', '--id', proposal!.id, '--confirm', '--days', '1');
  assert.match(out, /optimization opt-/);
  const applied = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'learning_applied' }> => e.kind === 'learning_applied');
  assert.ok(applied);
  const record = JSON.parse(readFileSync(join(dir, 'workspace', 'state', 'optimizations', applied.optimizationId + '.json'), 'utf8'));
  assert.equal(applied.expiresAt, JSON.parse(record.note).evaluation.endAt);
  assert.ok(applied.expiresAt && Date.parse(applied.expiresAt) > Date.now());
  const revoke = run('learning', 'revoke', '--id', applied.optimizationId, '--confirm');
  assert.match(revoke, /revoked/);
  assert.ok(ledger.all().some(e => e.kind === 'learning_revoked' && e.optimizationId === applied.optimizationId));
});
