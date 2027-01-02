import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { loadFrame } from '../application/frame.js';
import { loadPolicies } from '../application/policy.js';
import { buildDistinction } from '../core/distinction.js';
import { inferActionRegrets, proposeLearningChanges } from '../application/learning.js';
import type { Allocation, AttentionRequest, LedgerEvent } from '../core/types.js';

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

  // Hermetic: never inherit the developer's real model config/API keys from the repo root.
  const configPath = join(dir, 'mock-config.json');
  writeFileSync(configPath, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const env = {
    ...process.env, HOZO_CONFIG: configPath,
    DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', DASHSCOPE_API_KEY: '',
    HOZO_LEDGER: ledgerPath, HOZO_FRAME: framePath,
  };
  const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...args], { cwd: root, env, encoding: 'utf8' });

  const ingest = run('ingest', '--file', requestPath);
  assert.match(ingest, /"disposition": "accept"/);
  const inbox = run('inbox');
  assert.match(inbox, /【实现层】/);
  const act = run('act', '--id', 'e2e-1');
  assert.match(act, /act e2e-1/);
  const digest = run('digest');
  assert.match(digest, /allocations: 1/);
  assert.match(digest, /prepared: 1/);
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

test('CLI treats legacy unavailable records as read-only: inbox hides them and mutations are rejected without writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-e2e-legacy-readonly-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  writeFileSync(framePath, frame);
  const ledger = new Ledger(ledgerPath);
  ledger.appendAll([
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: { id: 'legacy-cli', source: 'test', summary: '旧记录', class: 'outcome', priority: 1 } },
    { kind: 'allocation', at: '2026-12-10T00:00:00.000Z', allocation: { requestIds: ['legacy-cli'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'A_attn unavailable: judge/prepare not configured', decidedAt: '2026-12-10T00:00:00.000Z' } },
  ]);
  const configPath = join(dir, 'ready.config.json');
  writeFileSync(configPath, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const env = { ...process.env, HOZO_CONFIG: configPath, DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', DASHSCOPE_API_KEY: '', HOZO_LEDGER: ledgerPath, HOZO_FRAME: framePath };
  const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...args], { cwd: root, env, encoding: 'utf8' });
  const inbox = run('inbox', '--json');
  assert.equal(inbox.trim(), '[]', 'legacy held row is not listed as pending');
  assert.equal(inbox.includes('legacy-cli'), false);
  const before = ledger.all().length;
  for (const command of [['prepare', '--id', 'legacy-cli'], ['disclose', '--id', 'legacy-cli'], ['act', '--id', 'legacy-cli'], ['defer', '--id', 'legacy-cli']]) {
    let failed = false;
    try { run(...command); } catch (error: any) { failed = true; assert.notEqual(error.status, 0); }
    assert.equal(failed, true, command.join(' ') + ' must reject a read-only legacy record');
  }
  assert.equal(new Ledger(ledgerPath).all().length, before, 'rejected CLI commands append no ledger event');
});

test('CLI e2e: dozing-cat local index lists, filters, shows, and searches offline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-dozing-cat-'));
  const configPath = join(dir, 'mock-config.json');
  writeFileSync(configPath, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const env = { ...process.env, HOZO_CONFIG: configPath, DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', DASHSCOPE_API_KEY: '', HOZO_HOME: join(dir, 'home') };
  const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...args], { cwd: root, env, encoding: 'utf8' });
  const list = run('dozing-cat', 'list');
  assert.match(list, /read-only local index/);
  assert.match(list, /dc-automation-pipeline \| solution \| Seed/);
  assert.match(list, /dc-decision-first \| constraint \| Seed/);
  assert.match(list, /dc-friction-as-signal \| solution \| Tree/);
  const constraints = run('dozing-cat', 'list', '--kind', 'constraint');
  assert.match(constraints, /dc-decision-first/);
  assert.match(constraints, /dc-agent-permission-system/);
  assert.doesNotMatch(constraints, /dc-automation-pipeline/);
  let badKind = false;
  try { run('dozing-cat', 'list', '--kind'); } catch (error: any) { badKind = error.status !== 0 && /--kind requires solution or constraint/.test(String(error.stderr)); }
  assert.equal(badKind, true, 'a missing --kind value fails loudly instead of listing everything');
  const show = run('dozing-cat', 'show', 'dc-hook-observability');
  for (const field of ['trigger:', 'executor:', 'verifier:', 'notifier:', 'constraints:', 'failure modes:', 'degradation:', 'alert:', 'idempotency:', 'evidence:', 'hozo use:', 'review:']) {
    assert.ok(show.includes(field), 'show prints ' + field);
  }
  assert.match(show, /source: wiki\/concepts\/hook-observability\.md/);
  assert.match(show, /needs-review/);
  const search = run('dozing-cat', 'search', '摩擦');
  assert.match(search, /dc-friction-as-signal/);
  assert.match(search, /card\(s\) for/);
  let unknown = false;
  try { run('dozing-cat', 'show', 'dc-unknown'); } catch (error: any) { unknown = error.status !== 0 && /unknown card/.test(String(error.stderr)); }
  assert.equal(unknown, true, 'unknown card ids fail loudly');
  const due = JSON.parse(run('dozing-cat', 'due', '--days', '60', '--json'));
  assert.equal(due.horizonDays, 60);
  assert.equal(due.items.length, 7);
  assert.ok(due.items.every((item: any) => item.state === 'upcoming' && item.reviewAt === '2027-01-13'));
  const noneDue = JSON.parse(run('dozing-cat', 'due', '--days', '0', '--json'));
  assert.equal(noneDue.items.length, 0, 'cards outside the horizon are filtered out of the CLI reminder');
  const dueText = run('dozing-cat', 'due', '--days', '60');
  assert.match(dueText, /reviewAt=2027-01-13/);
  assert.match(dueText, /upcoming/);
});

test('CLI e2e: policy maintain retires dead declarations, reconciles the Frame, and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-policy-maintain-'));
  const framePath = join(dir, 'frame.md');
  const libraryPath = join(dir, 'policies.yaml');
  const ledgerPath = join(dir, 'ledger.jsonl');
  writeFileSync(framePath, frame.replace('autonomy: { level: 2 }', 'policies: [P-ATTN-01, P-ATTN-02, P-ATTN-03, P-ATTN-04, P-ATTN-06]\nautonomy: { level: 2 }'));
  writeFileSync(libraryPath, [
    'version: 1', 'asOf: 2026-12-29', 'status: active', 'library:', '  review: weekly', 'policies:',
    '  - { id: P-ATTN-01, rule: never, status: active }',
    '  - { id: P-ATTN-02, rule: absorb, status: active, reviewAt: "2099-01-01" }',
    '  - { id: P-ATTN-03, rule: delegate, status: active }',
    '  - { id: P-ATTN-04, rule: merge, status: active, reviewAt: "2099-01-01" }',
    '  - { id: P-ATTN-06, rule: return, status: active }',
    'invariants: []', 'constitutional: []', '',
  ].join('\n'));
  const configPath = join(dir, 'mock-config.json');
  writeFileSync(configPath, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const env = { ...process.env, HOZO_CONFIG: configPath, DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', DASHSCOPE_API_KEY: '', HOZO_HOME: join(dir, 'home'), HOZO_FRAME: framePath, HOZO_LEDGER: ledgerPath, HOZO_POLICIES: libraryPath };
  const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...args], { cwd: root, env, encoding: 'utf8' });
  const beforeFrame = readFileSync(framePath, 'utf8');
  const beforeLibrary = readFileSync(libraryPath, 'utf8');
  const dry = run('policy', 'maintain', '--dry-run');
  assert.match(dry, /action\(s\) \(dry run\)/);
  assert.match(dry, /retire P-ATTN-01/);
  assert.equal(readFileSync(framePath, 'utf8'), beforeFrame, 'dry-run does not write the Frame');
  assert.equal(readFileSync(libraryPath, 'utf8'), beforeLibrary, 'dry-run does not write the library');
  const applied = run('policy', 'maintain');
  assert.match(applied, /retire P-ATTN-01/);
  assert.match(applied, /drop_confirmation P-ATTN-01/);
  assert.match(applied, /backups: /);
  assert.deepEqual([...loadFrame(framePath).raw.policies as string[]], ['P-ATTN-02', 'P-ATTN-04']);
  const lib = loadPolicies(libraryPath);
  for (const id of ['P-ATTN-01', 'P-ATTN-03', 'P-ATTN-06']) {
    const entry = lib.policies.find(p => p.id === id)!;
    assert.equal(entry.status, 'retired');
    assert.equal(entry.retiredBy, 'a_attn');
  }
  const again = run('policy', 'maintain');
  assert.match(again, /policy maintenance: no changes/);
  const listed = run('policy');
  assert.match(listed, /P-ATTN-01 \| retired \| confirmed=no \| implemented=no \| effective=no/);
  assert.match(listed, /P-ATTN-02 \| active \| confirmed=yes \| implemented=yes \| effective=yes/);
});

test('CLI e2e: policy outcomes is read-only and reports request follow-up states', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-policy-outcomes-'));
  const ledgerPath = join(dir, 'ledger.jsonl');
  const ledger = new Ledger(ledgerPath);
  const req: AttentionRequest = { id: 'po-req', source: 'test', summary: 'policy outcome', class: 'outcome', priority: 1 };
  const alloc: Allocation = { requestIds: [req.id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'low-risk outcome', decidedAt: '2027-01-01T00:00:00.000Z' };
  ledger.append({ kind: 'request_received', at: '2027-01-01T00:00:00.000Z', request: req });
  ledger.append({ kind: 'allocation', at: '2027-01-01T00:00:01.000Z', allocation: alloc });
  ledger.append({ kind: 'policy_hit', at: '2027-01-01T00:00:01.000Z', policyId: 'P-ATTN-02', requestId: req.id });
  ledger.append({ kind: 'acted', at: '2027-01-01T00:00:05.000Z', requestId: req.id, form: 'now' });
  const before = readFileSync(ledgerPath, 'utf8');
  const env = { ...process.env, HOZO_HOME: join(dir, 'home'), HOZO_ATTENTION_DIR: join(dir, 'attention'), HOZO_LEDGER: ledgerPath };
  const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...args], { cwd: root, env, encoding: 'utf8' });
  const json = JSON.parse(run('policy', 'outcomes', '--json'));
  assert.equal(json.policies['P-ATTN-02'].hits, 1);
  assert.equal(json.policies['P-ATTN-02'].requests, 1);
  assert.equal(json.policies['P-ATTN-02'].outcomeRequests, 1);
  assert.equal(json.policies['P-ATTN-02'].actedRequests, 1);
  assert.equal(json.policies['P-ATTN-02'].states.delivered, 1);
  assert.equal(json.policies['P-ATTN-02'].dispositions.accept, 1);
  assert.equal(readFileSync(ledgerPath, 'utf8'), before, 'policy outcomes is read-only');
  assert.match(run('policy', 'outcomes'), /states=.*delivered=1/);
});

test('CLI e2e: dozing-cat usage is read-only and reports card references with request outcomes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-dozing-usage-'));
  try {
    const ledgerPath = join(dir, 'ledger.jsonl');
    const ledger = new Ledger(ledgerPath);
    const req: AttentionRequest = { id: 'dcu-req', source: 'test', summary: 'card usage', class: 'decide', priority: 2 };
    const alloc: Allocation = { requestIds: [req.id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'test', decidedAt: '2027-01-01T00:00:00.000Z' };
    ledger.append({ kind: 'request_received', at: '2027-01-01T00:00:00.000Z', request: req });
    ledger.append({ kind: 'allocation', at: '2027-01-01T00:00:01.000Z', allocation: alloc });
    ledger.append({ kind: 'prepared', at: '2027-01-01T00:00:02.000Z', requestId: req.id, prepared: { requestId: req.id, kind: 'decision_brief', content: 'draft', createdAt: '2027-01-01T00:00:02.000Z', engine: 'llm', references: ['dc-decision-first', 'dc-workflow-sedimentation'] } });
    ledger.append({ kind: 'acted', at: '2027-01-01T00:00:05.000Z', requestId: req.id, form: 'now' });
    ledger.append({ kind: 'prepared', at: '2027-01-01T00:00:06.000Z', requestId: 'dcu-unknown-req', prepared: { requestId: 'dcu-unknown-req', kind: 'decision_brief', content: 'draft', createdAt: '2027-01-01T00:00:06.000Z', engine: 'llm', references: ['dc-agent-permission-system'] } });
    const before = readFileSync(ledgerPath, 'utf8');
    const env = { ...process.env, HOZO_HOME: join(dir, 'home'), HOZO_ATTENTION_DIR: join(dir, 'attention'), HOZO_LEDGER: ledgerPath };
    const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...args], { cwd: root, env, encoding: 'utf8' });
    const json = JSON.parse(run('dozing-cat', 'usage', '--json'));
    assert.equal(json.cards['dc-decision-first'].references, 1);
    assert.equal(json.cards['dc-decision-first'].requests, 1);
    assert.equal(json.cards['dc-decision-first'].outcomeRequests, 1);
    assert.equal(json.cards['dc-decision-first'].states.delivered, 1);
    assert.equal(json.cards['dc-decision-first'].actedRequests, 1);
    assert.equal(json.cards['dc-decision-first'].dispositions.accept, 1);
    assert.equal(json.cards['dc-workflow-sedimentation'].references, 1);
    assert.equal(json.cards['dc-hook-observability'].references, 0);
    assert.equal(json.cards['dc-agent-permission-system'].states.unknown, 1);
    assert.equal(json.references.length, 3);
    assert.equal(json.references.find((row: any) => row.requestId === 'dcu-req' && row.cardId === 'dc-decision-first').acted, true);
    assert.match(run('dozing-cat', 'usage'), /dc-decision-first \| constraint \| references=1 .*delivered=1.*acted=1/);
    assert.equal(readFileSync(ledgerPath, 'utf8'), before, 'dozing-cat usage is read-only');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI e2e: friction scan reports read-only candidates and does not modify the ledger', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-friction-'));
  const ledgerPath = join(dir, 'ledger.jsonl');
  const configPath = join(dir, 'mock-config.json');
  writeFileSync(configPath, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const ledger = new Ledger(ledgerPath);
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
  for (const id of ['fric-1', 'fric-2', 'fric-3']) {
    ledger.append({ kind: 'request_received', at: twoHoursAgo, request: { id, source: 'test', summary: 'repeated noise', class: 'signal', priority: 1 } });
    ledger.append({ kind: 'ignore', at: twoHoursAgo, requestId: id });
  }
  ledger.append({ kind: 'resolution', at: twoHoursAgo, resolution: { id: 'fric-res', requestId: 'fric-req', capability: 'dsh.approval', status: 'submitted', attempt: 1, idempotencyKey: 'fric-key', at: twoHoursAgo } });
  const before = readFileSync(ledgerPath, 'utf8');
  const env = { ...process.env, HOZO_CONFIG: configPath, DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', DASHSCOPE_API_KEY: '', HOZO_HOME: join(dir, 'home'), HOZO_ATTENTION_DIR: join(dir, 'attention'), HOZO_LEDGER: ledgerPath };
  const runCli = (...cliArgs: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...cliArgs], { cwd: root, env, encoding: 'utf8' });
  const outboxDir = join(dir, 'attention', 'workspace', 'outbox', 'friction-cards');
  const scan = runCli('friction', 'scan', '--json');
  assert.equal(scan.status, 0, String(scan.stderr));
  assert.equal(scan.stderr, '', '--json keeps stdout pure and writes no note without flags');
  const feed = JSON.parse(scan.stdout);
  assert.equal(feed.readOnly, true);
  assert.ok(feed.candidates.some((c: any) => c.kind === 'repeated_ignore' && c.frequency === 3));
  assert.ok(feed.candidates.some((c: any) => c.kind === 'source_receipt_unresolved' && c.id === 'friction:receipt:dsh.approval:submitted'));
  assert.equal(existsSync(outboxDir), false, 'scan without --outbox writes no cards');
  assert.equal(readFileSync(ledgerPath, 'utf8'), before, 'scan is read-only');
  const writeRun = runCli('friction', 'scan', '--write', '--json');
  assert.equal(writeRun.status, 0, String(writeRun.stderr));
  const writtenFeed = JSON.parse(writeRun.stdout);
  assert.equal(writtenFeed.readOnly, true);
  assert.match(String(writeRun.stderr), /written: /);
  const feedPath = join(dir, 'attention', 'workspace', 'state', 'friction-feed.json');
  const persisted = JSON.parse(readFileSync(feedPath, 'utf8'));
  assert.equal(persisted.readOnly, true);
  assert.ok(persisted.candidates.some((c: any) => c.kind === 'repeated_ignore'));
  assert.equal(existsSync(outboxDir), false, '--write does not write cards');
  assert.equal(readFileSync(ledgerPath, 'utf8'), before, '--write persists only the derived feed');
  const outboxRun = runCli('friction', 'scan', '--outbox', '--json');
  assert.equal(outboxRun.status, 0, String(outboxRun.stderr));
  const outboxFeed = JSON.parse(outboxRun.stdout);
  assert.equal(outboxFeed.readOnly, true);
  assert.equal(outboxFeed.candidates.length, 2);
  assert.match(String(outboxRun.stderr), /outbox: 2 written/);
  const cards = readdirSync(outboxDir).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(outboxDir, name), 'utf8')));
  assert.equal(cards.length, 2);
  assert.ok(cards.some((c: any) => c.id === 'friction:ignore:test:signal' && c.status === 'candidate' && c.frequency === 3));
  assert.ok(cards.some((c: any) => c.id === 'friction:receipt:dsh.approval:submitted' && c.kind === 'source_receipt_unresolved'));
  assert.equal(readFileSync(ledgerPath, 'utf8'), before, '--outbox writes only local review cards');
  const dcOutboxDir = join(dir, 'attention', 'workspace', 'outbox', 'dozing-cat');
  const listEmpty = runCli('dozing-cat', 'outbox', '--list', '--json');
  assert.equal(listEmpty.status, 0, String(listEmpty.stderr));
  assert.deepEqual(JSON.parse(listEmpty.stdout).entries, []);
  const propose = runCli('dozing-cat', 'outbox', '--from-friction', 'friction:ignore:test:signal', '--json');
  assert.equal(propose.status, 0, String(propose.stderr));
  const proposed = JSON.parse(propose.stdout);
  assert.equal(proposed.written, true);
  assert.equal(proposed.entry.status, 'pending');
  assert.equal(proposed.entry.frictionCardId, 'friction:ignore:test:signal');
  assert.equal(proposed.entry.frequency, 3);
  assert.equal(proposed.entry.review.status, 'pending');
  const serializedEntry = JSON.stringify(proposed.entry);
  assert.equal(serializedEntry.includes('fric-1'), false, 'raw request id is not copied to the Dozing-cat outbox');
  assert.equal(serializedEntry.includes('repeated noise'), false, 'raw request summary is not copied');
  assert.equal(serializedEntry.includes('allocation request'), false, 'raw evidence lines are not copied');
  assert.equal(readdirSync(dcOutboxDir).filter(n => n.endsWith('.json')).length, 1);
  const listed = runCli('dozing-cat', 'outbox', '--list', '--json');
  assert.equal(listed.status, 0, String(listed.stderr));
  const listedEntries = JSON.parse(listed.stdout).entries;
  assert.equal(listedEntries.length, 1);
  assert.equal(listedEntries[0].id, proposed.entry.id);
  assert.equal(readFileSync(ledgerPath, 'utf8'), before, 'Dozing-cat outbox writes only local pending candidates');
});

test('CLI e2e: friction automation turns a repeated-fallback Friction Card into proposed candidates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-automation-'));
  const ledgerPath = join(dir, 'ledger.jsonl');
  const configPath = join(dir, 'mock-config.json');
  writeFileSync(configPath, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const ledger = new Ledger(ledgerPath);
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
  for (const id of ['auto-1', 'auto-2', 'auto-3']) {
    ledger.append({ kind: 'allocation', at: twoHoursAgo, allocation: { requestIds: [id], reason: 'Hozo not ready: judge/prepare not configured' } } as any);
  }
  const before = readFileSync(ledgerPath, 'utf8');
  const env = { ...process.env, HOZO_CONFIG: configPath, DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', DASHSCOPE_API_KEY: '', HOZO_HOME: join(dir, 'home'), HOZO_ATTENTION_DIR: join(dir, 'attention'), HOZO_LEDGER: ledgerPath };
  const runCli = (...cliArgs: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...cliArgs], { cwd: root, env, encoding: 'utf8' });
  const autoDir = join(dir, 'attention', 'workspace', 'outbox', 'automation-candidates');
  const scan = runCli('friction', 'scan', '--outbox', '--json');
  assert.equal(scan.status, 0, String(scan.stderr));
  assert.equal(existsSync(autoDir), false, 'friction scan does not generate automation candidates');
  const generated = runCli('friction', 'automation', '--from-card', 'friction:fallback:attn_unready', '--json');
  assert.equal(generated.status, 0, String(generated.stderr));
  const out = JSON.parse(generated.stdout);
  assert.equal(out.written.length, 2);
  const watch = out.candidates.find((c: any) => c.id.endsWith(':fallback-watch'));
  const restore = out.candidates.find((c: any) => c.id.endsWith(':restore-readiness'));
  assert.equal(watch.owner, 'A_attn');
  assert.equal(watch.confirmation.required, false);
  assert.equal(restore.owner, 'owner');
  assert.equal(restore.confirmation.required, true);
  assert.equal(restore.confirmation.status, 'pending');
  const candidateText = JSON.stringify(out.candidates);
  assert.equal(candidateText.includes('auto-1'), false, 'raw request ids are not copied into automation candidates');
  assert.equal(readdirSync(autoDir).filter(n => n.endsWith('.json')).length, 2);
  const listed = runCli('friction', 'automation', '--list', '--json');
  assert.equal(listed.status, 0, String(listed.stderr));
  assert.equal(JSON.parse(listed.stdout).candidates.length, 2);
  assert.equal(readFileSync(ledgerPath, 'utf8'), before, 'automation candidates are local proposals only');
});

test('CLI e2e: dozing-cat feed previews only pending rows and leaves the FEED file unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-dc-feed-'));
  const feedPath = join(dir, 'FEED.md');
  const feedText = ['| # | 状态 | 标题 | URL | 来源 | 来源层级 | DC相关域 |', '|---|---|---|---|---|---|---|', '| 1 | pending | Pending item | https://example.org/p | arxiv | 原始论文 | agent-harness |', '| 2 | ingested | Done item | https://example.org/d | arxiv | 原始论文 | memory |'].join('\n');
  writeFileSync(feedPath, feedText);
  const configPath = join(dir, 'mock-config.json');
  writeFileSync(configPath, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const env = { ...process.env, HOZO_CONFIG: configPath, DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', DASHSCOPE_API_KEY: '', HOZO_HOME: join(dir, 'home'), HOZO_LEDGER: join(dir, 'ledger.jsonl') };
  const out = execFileSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', 'dozing-cat', 'feed', '--file', feedPath, '--json'], { cwd: root, env, encoding: 'utf8' });
  const preview = JSON.parse(out);
  assert.equal(preview.readOnly, true);
  assert.equal(preview.totalRows, 2);
  assert.equal(preview.pendingRows, 1);
  assert.equal(preview.requests.length, 1);
  assert.equal(preview.requests[0].source, 'dozing-cat-feed');
  assert.match(preview.sourceGap, /no live Dozing-cat Feed\/Inbox entry/);
  assert.equal(readFileSync(feedPath, 'utf8'), feedText, 'preview is read-only');
});
