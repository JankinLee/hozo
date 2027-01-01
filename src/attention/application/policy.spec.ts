import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inferPolicyRef, loadPolicies, policyHealth, policyHitStats, type PolicyLibrary } from './policy.js';
import { maintainPolicies } from './policy-maintenance.js';
import { acquireFileLock, autonomyTransactionPath, sha256Text } from './autonomy-recovery.js';
import { loadFrame, parseFrameContent, updateFrameContent } from './frame.js';
import { confirmedPolicyIds, effectivePolicyIds, isPolicyEffective } from '../core/policy-gate.js';
import type { Allocation, AttentionRequest, Frame } from '../core/types.js';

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

test('unimplemented delegate/return policies are not inferred', () => {
  assert.equal(inferPolicyRef(request, alloc({ execution: 'delegate' }), frame), undefined);
  assert.equal(inferPolicyRef(request, alloc({ disposition: 'return' }), frame), undefined);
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

test('policy health reports declaration/implementation/lifecycle drift without changing policy semantics', () => {
  const lib: PolicyLibrary = {
    version: 1,
    asOf: '2026-12-30',
    status: 'active',
    policies: [
      { id: 'P-ATTN-01', rule: 'never', status: 'active', reviewAt: '2026-01-01', retireIf: 'dead label' },
      { id: 'P-ATTN-02', rule: 'absorb', status: 'retired', reviewAt: '2099-01-01' },
      { id: 'P-ATTN-03', rule: 'delegate', status: 'active', reviewAt: '2099-01-01' },
    ],
    invariants: [],
    constitutional: [],
  };
  const f = { raw: { policies: ['P-ATTN-01', 'P-ATTN-02', 'P-ATTN-03', 'P-ATTN-99'] } } as unknown as Frame;
  const health = policyHealth(lib, f, { 'P-ATTN-02': { hits: 1, lastHit: '2026-12-29T00:00:00.000Z' } }, new Date('2026-12-30T00:00:00.000Z'));
  assert.deepEqual(health.effective, [], 'effective = Frame-confirmed AND library-active AND implemented');
  assert.deepEqual(health.confirmed, ['P-ATTN-01', 'P-ATTN-02', 'P-ATTN-03', 'P-ATTN-99']);
  const kinds = health.issues.map(i => i.policyId + ':' + i.kind);
  assert.ok(kinds.includes('P-ATTN-01:unimplemented'));
  assert.ok(kinds.includes('P-ATTN-01:review_due'));
  assert.ok(kinds.includes('P-ATTN-03:unimplemented'), 'delegate policy has no runtime consumer in this snapshot');
  assert.ok(kinds.includes('P-ATTN-02:library_inactive_confirmed'), 'library status drift is surfaced, not silently resolved');
  assert.ok(kinds.includes('P-ATTN-99:not_in_library'));
  const due = health.issues.find(i => i.policyId === 'P-ATTN-01' && i.kind === 'review_due');
  assert.ok(due?.detail.includes('hits=0') && due?.detail.includes('retireIf: dead label'));
});

const maintenanceFrame = [
  '# maintenance frame', '', '```yaml',
  'domain: work', 'version: 1', 'status: active', 'todo: []',
  'goal:', '  - { id: g1, text: maintenance goal, doneWhen: maintenance done }',
  'outOfScope: []', 'never: ["never-match"]',
  'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: glance }',
  'priorityRules: []',
  'budget: { deepPerDay: 6, glancePerDay: 20, interruptionsPerHour: 3 }',
  'policies: [P-ATTN-01, P-ATTN-02, P-ATTN-03, P-ATTN-04, P-ATTN-06, P-ATTN-99]',
  'autonomy: { level: 2 }', '```', '',
].join('\n');

const maintenanceLibrary = [
  'version: 1', 'asOf: 2026-12-29', 'status: active', 'library:', '  review: weekly',
  'policies:',
  '  - { id: P-ATTN-01, rule: never, status: active, reviewAt: "2099-01-01", retireIf: dead }',
  '  - { id: P-ATTN-02, rule: absorb, status: active, reviewAt: "2026-12-20", retireIf: unused }',
  '  - { id: P-ATTN-03, rule: delegate, status: active }',
  '  - { id: P-ATTN-04, rule: merge, status: active, reviewAt: "2099-01-01" }',
  '  - { id: P-ATTN-06, rule: return, status: active }',
  '  - { id: P-ATTN-99, rule: unknown, status: retired }',
  'invariants: []', 'constitutional: []', '',
].join('\n');

test('A_attn policy maintenance retires dead declarations, reviews implemented policies, and reconciles Frame confirmations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pol-maintenance-'));
  const libraryPath = join(dir, 'policies.yaml');
  const framePath = join(dir, 'frame.md');
  writeFileSync(libraryPath, maintenanceLibrary);
  writeFileSync(framePath, maintenanceFrame);
  const result = maintainPolicies({
    libraryPath, framePath, now: new Date('2026-12-30T00:00:00.000Z'),
    stats: { 'P-ATTN-02': { hits: 3, lastHit: '2026-12-29T01:02:03.000Z' } },
  });
  assert.equal(result.changed, true);
  const actions = result.actions.map(a => a.kind + ':' + a.policyId);
  assert.ok(actions.includes('retire:P-ATTN-01'));
  assert.ok(actions.includes('retire:P-ATTN-03'));
  assert.ok(actions.includes('retire:P-ATTN-06'));
  assert.ok(actions.includes('review:P-ATTN-02'));
  for (const id of ['P-ATTN-01', 'P-ATTN-03', 'P-ATTN-06', 'P-ATTN-99']) assert.ok(actions.includes('drop_confirmation:' + id), 'stale Frame confirmation dropped: ' + id);
  assert.equal(actions.includes('retire:P-ATTN-99'), false, 'an already-retired entry is not retired again');
  const lib = loadPolicies(libraryPath);
  for (const id of ['P-ATTN-01', 'P-ATTN-03', 'P-ATTN-06']) {
    const entry = lib.policies.find(p => p.id === id)!;
    assert.equal(entry.status, 'retired');
    assert.equal(entry.retiredBy, 'a_attn');
    assert.ok(entry.retiredAt && entry.retiredReason, id + ' keeps a traceable retirement record');
  }
  assert.match(lib.policies.find(p => p.id === 'P-ATTN-01')!.supersededBy ?? '', /never/);
  assert.match(lib.policies.find(p => p.id === 'P-ATTN-03')!.supersededBy ?? '', /bounded_act/);
  const p2 = lib.policies.find(p => p.id === 'P-ATTN-02')!;
  assert.equal(p2.status, 'active');
  assert.equal(p2.reviewAt, '2027-01-06', 'weekly review interval extends the next review date');
  assert.equal(p2.lastReviewedAt, '2026-12-30T00:00:00.000Z');
  assert.equal(p2.reviewCount, 1);
  assert.equal(p2.lastReviewHits, 3);
  assert.equal(p2.lastReviewLastHit, '2026-12-29T01:02:03.000Z');
  assert.equal(lib.policies.find(p => p.id === 'P-ATTN-04')!.reviewAt, '2099-01-01', 'not-yet-due policy is untouched');
  const frame = loadFrame(framePath);
  assert.deepEqual([...confirmedPolicyIds(frame)], ['P-ATTN-02', 'P-ATTN-04']);
  assert.equal(frame.version, 1, 'policy-list maintenance does not bump the Frame version');
  assert.deepEqual(frame.goal, loadFrame(framePath).goal);
  assert.ok(existsSync(libraryPath + '.bak') && existsSync(framePath + '.bak'), 'maintenance keeps recoverable backups');
  const again = maintainPolicies({ libraryPath, framePath, now: new Date('2026-12-30T02:00:00.000Z') });
  assert.equal(again.changed, false);
  assert.deepEqual(again.actions, []);
  const health = policyHealth(loadPolicies(libraryPath), loadFrame(framePath), {}, new Date('2026-12-30T00:00:00.000Z'));
  assert.deepEqual(health.issues, []);
  assert.deepEqual(health.effective, ['P-ATTN-02', 'P-ATTN-04']);
});

test('policy maintenance dry-run reports actions without writing files or backups', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pol-dryrun-'));
  const libraryPath = join(dir, 'policies.yaml');
  const framePath = join(dir, 'frame.md');
  writeFileSync(libraryPath, maintenanceLibrary);
  writeFileSync(framePath, maintenanceFrame);
  const beforeLib = readFileSync(libraryPath, 'utf8');
  const beforeFrame = readFileSync(framePath, 'utf8');
  const result = maintainPolicies({ libraryPath, framePath, now: new Date('2026-12-30T00:00:00.000Z'), dryRun: true });
  assert.ok(result.actions.length > 0);
  assert.equal(result.changed, true);
  assert.equal(readFileSync(libraryPath, 'utf8'), beforeLib);
  assert.equal(readFileSync(framePath, 'utf8'), beforeFrame);
  assert.equal(existsSync(libraryPath + '.bak'), false);
  assert.equal(existsSync(framePath + '.bak'), false);
});

test('maintenance drops a Frame confirmation when an implemented policy is retired in the library', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pol-retired-impl-'));
  const libraryPath = join(dir, 'policies.yaml');
  const framePath = join(dir, 'frame.md');
  writeFileSync(framePath, maintenanceFrame.replace('[P-ATTN-01, P-ATTN-02, P-ATTN-03, P-ATTN-04, P-ATTN-06, P-ATTN-99]', '[P-ATTN-02, P-ATTN-04]'));
  writeFileSync(libraryPath, 'version: 1\nasOf: 2026-12-29\nstatus: active\npolicies:\n  - { id: P-ATTN-02, rule: absorb, status: retired }\n  - { id: P-ATTN-04, rule: merge, status: active, reviewAt: "2099-01-01" }\ninvariants: []\nconstitutional: []\n');
  const before = policyHealth(loadPolicies(libraryPath), loadFrame(framePath), {}, new Date('2026-12-30T00:00:00.000Z'));
  assert.deepEqual(before.effective, ['P-ATTN-04'], 'a retired library policy is not effective even while stale Frame confirmation exists');
  const result = maintainPolicies({ libraryPath, framePath, now: new Date('2026-12-30T00:00:00.000Z') });
  assert.ok(result.actions.some(a => a.kind === 'drop_confirmation' && a.policyId === 'P-ATTN-02'));
  assert.deepEqual([...confirmedPolicyIds(loadFrame(framePath))], ['P-ATTN-04']);
  const health = policyHealth(loadPolicies(libraryPath), loadFrame(framePath), {}, new Date('2026-12-30T00:00:00.000Z'));
  assert.deepEqual(health.issues, []);
  assert.deepEqual(health.effective, ['P-ATTN-04']);
});

test('loaded Frames enforce library-active in the runtime policy gate and refresh when the library changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pol-runtime-gate-'));
  const libraryPath = join(dir, 'policies.yaml');
  const framePath = join(dir, 'frame.md');
  let writeTick = 0;
  const writeLibrary = (text: string) => {
    writeFileSync(libraryPath, text);
    // Two same-size writes in the same millisecond can keep the same mtime on Windows. Bump the
    // explicit mtime so this test deterministically exercises the runtime cache's mtime refresh.
    const stamp = new Date(Date.UTC(2026, 11, 30, 0, 0, ++writeTick));
    utimesSync(libraryPath, stamp, stamp);
  };
  writeFileSync(framePath, maintenanceFrame.replace('[P-ATTN-01, P-ATTN-02, P-ATTN-03, P-ATTN-04, P-ATTN-06, P-ATTN-99]', '[P-ATTN-02, P-ATTN-04]'));
  writeLibrary('version: 1\nasOf: 2026-12-30\nstatus: active\npolicies:\n  - { id: P-ATTN-02, rule: absorb, status: active, reviewAt: "2099-01-01" }\n  - { id: P-ATTN-04, rule: merge, status: retired }\ninvariants: []\nconstitutional: []\n');
  const prev = process.env.HOZO_POLICIES;
  process.env.HOZO_POLICIES = libraryPath;
  try {
    const frame = loadFrame(framePath);
    assert.equal(isPolicyEffective(frame, 'P-ATTN-02'), true);
    assert.equal(isPolicyEffective(frame, 'P-ATTN-04'), false, 'Frame confirmation + implementation is not enough when library marks it retired');
    assert.deepEqual([...effectivePolicyIds(frame)].sort(), ['P-ATTN-02']);
    writeLibrary('version: 1\nasOf: 2026-12-30\nstatus: active\npolicies:\n  - { id: P-ATTN-02, rule: absorb, status: retired }\n  - { id: P-ATTN-04, rule: merge, status: active, reviewAt: "2099-01-01" }\ninvariants: []\nconstitutional: []\n');
    const refreshed = loadFrame(framePath);
    assert.deepEqual([...effectivePolicyIds(refreshed)].sort(), ['P-ATTN-04'], 'mtime change reloads the active library view');
    writeLibrary('version: 1\nasOf: 2026-12-30\nstatus: paused\npolicies:\n  - { id: P-ATTN-02, rule: absorb, status: active }\n  - { id: P-ATTN-04, rule: merge, status: active }\ninvariants: []\nconstitutional: []\n');
    assert.deepEqual([...effectivePolicyIds(loadFrame(framePath))], [], 'an inactive whole library turns all policies off');
    assert.deepEqual(policyHealth(loadPolicies(libraryPath), loadFrame(framePath), {}, new Date('2026-12-30T00:00:00.000Z')).effective, [], 'health effective matches the inactive-library runtime gate');
    writeLibrary('version: 1\npolicies: [\n');
    assert.deepEqual([...effectivePolicyIds(loadFrame(framePath))], [], 'a present but unreadable library fails closed');
  } finally {
    if (prev === undefined) delete process.env.HOZO_POLICIES; else process.env.HOZO_POLICIES = prev;
  }
});

test('maintenance reports a non-active Frame warning, still applies library-only changes, and does not throw or touch the Frame', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pol-draft-frame-'));
  const libraryPath = join(dir, 'policies.yaml');
  const framePath = join(dir, 'frame.md');
  writeFileSync(libraryPath, maintenanceLibrary);
  writeFileSync(framePath, maintenanceFrame.replace('status: active', 'status: draft'));
  const beforeFrame = readFileSync(framePath, 'utf8');
  const result = maintainPolicies({ libraryPath, framePath, now: new Date('2026-12-30T00:00:00.000Z') });
  assert.equal(result.changed, true, 'library maintenance still applies');
  assert.ok(result.actions.some(a => a.kind === 'retire' && a.policyId === 'P-ATTN-01'));
  assert.ok(result.warnings.some(w => /Frame not readable\/active/.test(w)), 'the skipped Frame cleanup is explicit');
  assert.equal(readFileSync(framePath, 'utf8'), beforeFrame, 'an inactive Frame is not rewritten or backed up');
  assert.equal(existsSync(framePath + '.bak'), false);
  assert.equal(loadPolicies(libraryPath).policies.find(p => p.id === 'P-ATTN-01')?.status, 'retired');
  const again = maintainPolicies({ libraryPath, framePath, now: new Date('2026-12-30T01:00:00.000Z') });
  assert.equal(again.changed, false);
  assert.ok(again.warnings.some(w => /Frame not readable\/active/.test(w)));
});

test('maintenance returns a warning for a missing or unreadable library instead of throwing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pol-missing-lib-'));
  const framePath = join(dir, 'frame.md');
  writeFileSync(framePath, maintenanceFrame);
  const missing = maintainPolicies({ libraryPath: join(dir, 'missing.yaml'), framePath, now: new Date('2026-12-30T00:00:00.000Z') });
  assert.equal(missing.changed, false);
  assert.deepEqual(missing.actions, []);
  assert.ok(missing.warnings.some(w => /not found/.test(w)));
  const libraryPath = join(dir, 'policies.yaml');
  writeFileSync(libraryPath, 'version: 1\npolicies: [\n');
  const broken = maintainPolicies({ libraryPath, framePath, now: new Date('2026-12-30T00:00:00.000Z') });
  assert.equal(broken.changed, false);
  assert.ok(broken.warnings.some(w => /could not be read\/parsed/.test(w)));
  assert.equal(confirmedPolicyIds(loadFrame(framePath)).size, 6, 'the Frame is not modified when the library is unusable');
});

test('maintenance requests ledger hit stats lazily only when an implemented policy review is due', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pol-lazy-stats-'));
  const libraryPath = join(dir, 'policies.yaml');
  const framePath = join(dir, 'frame.md');
  writeFileSync(framePath, maintenanceFrame.replace('[P-ATTN-01, P-ATTN-02, P-ATTN-03, P-ATTN-04, P-ATTN-06, P-ATTN-99]', '[P-ATTN-02, P-ATTN-04]'));
  writeFileSync(libraryPath, 'version: 1\nasOf: 2026-12-30\nstatus: active\npolicies:\n  - { id: P-ATTN-02, rule: absorb, status: active, reviewAt: "2099-01-01" }\n  - { id: P-ATTN-04, rule: merge, status: active, reviewAt: "2099-01-01" }\ninvariants: []\nconstitutional: []\n');
  let calls = 0;
  const lazy = () => { calls++; return { 'P-ATTN-02': { hits: 5, lastHit: '2026-12-29T00:00:00.000Z' } }; };
  const noChange = maintainPolicies({ libraryPath, framePath, stats: lazy, now: new Date('2026-12-30T00:00:00.000Z') });
  assert.equal(noChange.changed, false);
  assert.equal(calls, 0, 'no ledger read when no review is due');
  writeFileSync(libraryPath, 'version: 1\nasOf: 2026-12-30\nstatus: active\npolicies:\n  - { id: P-ATTN-02, rule: absorb, status: active, reviewAt: "2026-12-20" }\n  - { id: P-ATTN-04, rule: merge, status: active, reviewAt: "2099-01-01" }\ninvariants: []\nconstitutional: []\n');
  const due = maintainPolicies({ libraryPath, framePath, stats: lazy, now: new Date('2026-12-30T00:00:00.000Z') });
  assert.equal(due.changed, true);
  assert.equal(calls, 1, 'ledger stats are read once when a review is due');
  assert.equal(loadPolicies(libraryPath).policies.find(p => p.id === 'P-ATTN-02')?.lastReviewHits, 5);
});

test('maintenance records zero hits for absent policy_hit data and leaves a due review unconsumed when stats fail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pol-review-evidence-'));
  const libraryPath = join(dir, 'policies.yaml');
  const framePath = join(dir, 'frame.md');
  const framePolicies = maintenanceFrame.replace('[P-ATTN-01, P-ATTN-02, P-ATTN-03, P-ATTN-04, P-ATTN-06, P-ATTN-99]', '[P-ATTN-02, P-ATTN-04]');
  const library = 'version: 1\nasOf: 2026-12-30\nstatus: active\npolicies:\n  - { id: P-ATTN-02, rule: absorb, status: active, reviewAt: "2026-12-20" }\n  - { id: P-ATTN-04, rule: merge, status: active, reviewAt: "2099-01-01" }\ninvariants: []\nconstitutional: []\n';
  writeFileSync(framePath, framePolicies);
  writeFileSync(libraryPath, library);
  const zero = maintainPolicies({ libraryPath, framePath, stats: {}, now: new Date('2026-12-30T00:00:00.000Z') });
  assert.ok(zero.actions.some(a => a.kind === 'review' && a.policyId === 'P-ATTN-02'));
  const p2zero = loadPolicies(libraryPath).policies.find(p => p.id === 'P-ATTN-02')!;
  assert.equal(p2zero.lastReviewHits, 0, 'no policy_hit events means 0 hits, not unknown');
  assert.equal(p2zero.lastReviewLastHit, null);
  assert.equal(p2zero.reviewAt, '2027-01-06');
  writeFileSync(libraryPath, library);
  const failed = maintainPolicies({ libraryPath, framePath, stats: () => { throw new Error('ledger unreadable'); }, now: new Date('2026-12-30T00:00:00.000Z') });
  assert.equal(failed.changed, false);
  assert.equal(failed.actions.some(a => a.kind === 'review' && a.policyId === 'P-ATTN-02'), false, 'a due review is not consumed without evidence');
  assert.ok(failed.warnings.some(w => /hit stats unavailable/.test(w)));
  const p2failed = loadPolicies(libraryPath).policies.find(p => p.id === 'P-ATTN-02')!;
  assert.equal(p2failed.reviewAt, '2026-12-20');
  assert.equal(p2failed.reviewCount, undefined);
});

test('maintenance reports a missing Frame in warnings while still applying library-only retirement', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pol-missing-frame-'));
  const libraryPath = join(dir, 'policies.yaml');
  writeFileSync(libraryPath, maintenanceLibrary);
  const result = maintainPolicies({ libraryPath, framePath: join(dir, 'missing-frame.md'), now: new Date('2026-12-30T00:00:00.000Z') });
  assert.equal(result.changed, true);
  assert.ok(result.actions.some(a => a.kind === 'retire' && a.policyId === 'P-ATTN-01'));
  assert.ok(result.warnings.some(w => /Frame not found/.test(w)));
  assert.equal(loadPolicies(libraryPath).policies.find(p => p.id === 'P-ATTN-01')?.status, 'retired');
});

test('maintenance does not overwrite the library when its maintenance lock is busy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pol-lock-busy-'));
  const libraryPath = join(dir, 'policies.yaml');
  const framePath = join(dir, 'frame.md');
  writeFileSync(libraryPath, maintenanceLibrary);
  writeFileSync(framePath, maintenanceFrame);
  const before = readFileSync(libraryPath, 'utf8');
  const release = acquireFileLock(libraryPath + '.maintenance.lock');
  try {
    const result = maintainPolicies({ libraryPath, framePath, now: new Date('2026-12-30T00:00:00.000Z') });
    assert.equal(result.changed, false);
    assert.deepEqual(result.actions, [], 'no action is reported when the library could not be written');
    assert.match(result.warnings.join(' '), /maintenance lock|lock is busy|write failed/);
    assert.equal(readFileSync(libraryPath, 'utf8'), before);
  } finally {
    release();
  }
});

test('maintenance recovers a pending autonomy journal before cleanup and dry-run leaves it untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-pol-journal-'));
  const framePath = join(dir, 'frame.md');
  const libraryPath = join(dir, 'policies.yaml');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const before = maintenanceFrame.replace('[P-ATTN-01, P-ATTN-02, P-ATTN-03, P-ATTN-04, P-ATTN-06, P-ATTN-99]', '[P-ATTN-01, P-ATTN-02, P-ATTN-04]');
  writeFileSync(framePath, before);
  writeFileSync(libraryPath, 'version: 1\nasOf: 2026-12-30\nstatus: active\npolicies:\n  - { id: P-ATTN-01, rule: never, status: active }\n  - { id: P-ATTN-02, rule: absorb, status: active, reviewAt: "2099-01-01" }\n  - { id: P-ATTN-04, rule: merge, status: active, reviewAt: "2099-01-01" }\ninvariants: []\nconstitutional: []\n');
  const afterText = updateFrameContent(before, { autonomy: { level: 3 } });
  const after = parseFrameContent(afterText);
  const txId = 'autonomy_tx_policy_maintenance';
  writeFileSync(autonomyTransactionPath(framePath), JSON.stringify({
    txId, framePath, ledgerPath, beforeHash: sha256Text(before), afterText,
    events: [
      { kind: 'frame_changed', at: '2026-12-30T00:00:00.000Z', version: after.version, reason: 'autonomy update', txId },
      { kind: 'autonomy', at: '2026-12-30T00:00:00.000Z', action: 'grant', level: 3, by: 'user', txId },
    ],
  }));
  const dry = maintainPolicies({ libraryPath, framePath, ledgerPath, dryRun: true, now: new Date('2026-12-30T00:00:00.000Z') });
  assert.ok(dry.warnings.some(w => /dry-run leaves it untouched/.test(w)));
  assert.equal(existsSync(autonomyTransactionPath(framePath)), true, 'dry-run does not recover or touch the journal');
  assert.equal(confirmedPolicyIds(loadFrame(framePath)).has('P-ATTN-01'), true, 'dry-run does not drop Frame confirmations');
  assert.equal(loadPolicies(libraryPath).policies.find(p => p.id === 'P-ATTN-01')?.status, 'active');
  const result = maintainPolicies({ libraryPath, framePath, ledgerPath, now: new Date('2026-12-30T00:00:00.000Z') });
  assert.equal(result.changed, true);
  assert.equal(existsSync(autonomyTransactionPath(framePath)), false, 'the journal is recovered and cleared before Frame cleanup');
  const frame = loadFrame(framePath, { policiesPath: libraryPath });
  assert.equal(frame.autonomy?.level, 3, 'the pending autonomy grant is recovered, not invalidated');
  assert.deepEqual([...frame.raw.policies as string[]], ['P-ATTN-02', 'P-ATTN-04']);
  assert.equal(loadPolicies(libraryPath).policies.find(p => p.id === 'P-ATTN-01')?.status, 'retired');
});
