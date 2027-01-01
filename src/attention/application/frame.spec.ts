import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frameReference, parseFrameContent, FrameError } from './frame.js';
import { POLICY_ACTIVE_IDS } from '../core/policy-gate.js';

const F = '```';

function frame(body: string): string {
  return '# frame\n\n' + F + 'yaml\n' + body + '\n' + F + '\n';
}

const base = [
  'domain: work',
  'version: 1',
  'status: active',
  'todo: []',
  'goal:',
  '  - { id: g1, text: "ship", doneWhen: "green" }',
  'outOfScope: []',
  'priorityRules: []',
  'budget:',
  '  deepPerDay: 1',
  '  glancePerDay: 2',
  '  interruptionsPerHour: 3',
  'never:',
  '  - "未 @ 我 的群消息"',
  'windows:',
  '  - { id: w1, start: "09:30", end: "11:00", depth: deep }',
].join('\n');

test('parses an active frame', () => {
  const f = parseFrameContent(frame(base));
  assert.equal(f.status, 'active');
  assert.equal(f.windows.length, 1);
  assert.equal(f.never.length, 1);
});

test('rejects draft frames', () => {
  const body = base.replace('status: active', 'status: draft');
  assert.throws(() => parseFrameContent(frame(body)), FrameError);
});

test('rejects non-empty todo', () => {
  const body = base.replace('todo: []', 'todo: ["fix"]');
  assert.throws(() => parseFrameContent(frame(body)), /todo/);
});

test('rejects empty never', () => {
  const body = base.replace('  - "未 @ 我 的群消息"', '  - " "');
  assert.throws(() => parseFrameContent(frame(body)), /never/);
});

test('rejects missing/invalid goal, windows, priorityRules and budget', () => {
  assert.throws(() => parseFrameContent(frame(base.replace(/goal:\n  - .*\n/, ''))), /goal/);
  assert.throws(() => parseFrameContent(frame(base.replace('doneWhen: "green"', 'doneWhen: ""'))), /doneWhen/);
  assert.throws(() => parseFrameContent(frame(base.replace('start: "09:30"', 'start: "not-a-time"'))), /start must be HH:MM/);
  assert.throws(() => parseFrameContent(frame(base.replace('depth: deep', 'depth: nonsense'))), /depth/);
  assert.throws(() => parseFrameContent(frame(base.replace('priorityRules: []', 'priorityRules:\n  - { class: nonsense, minPriority: 99 }'))), /priorityRule/);
  assert.throws(() => parseFrameContent(frame(base.replace('deepPerDay: 1', 'deepPerDay: -3'))), /budget/);
  assert.throws(() => parseFrameContent(frame(base.replace('outOfScope: []', 'outOfScope: 5'))), /outOfScope/);
});

test('parses explicit capabilityGrants and rejects illegal grant shapes fail-closed', () => {
  const valid = parseFrameContent(frame(base + '\ncapabilityGrants:\n  - { id: m10.source_return, grantedBy: owner, grantedAt: "2027-01-01T00:00:00Z", evidenceRefs: [ev-1, ev-2] }'));
  assert.deepEqual(valid.capabilityGrants, [{ id: 'm10.source_return', grantedBy: 'owner', grantedAt: '2027-01-01T00:00:00Z', evidenceRefs: ['ev-1', 'ev-2'] }]);
  const unknown = parseFrameContent(frame(base + '\ncapabilityGrants:\n  - { id: future.capability }'));
  assert.deepEqual(unknown.capabilityGrants, [{ id: 'future.capability' }], 'unknown ids are preserved but never resolve as granted');
  const bad = [
    'capabilityGrants: not-an-array',
    'capabilityGrants:\n  - m10.source_return',
    'capabilityGrants:\n  - { grantedBy: owner }',
    'capabilityGrants:\n  - { id: "" }',
    'capabilityGrants:\n  - { id: m10.source_return, grantedBy: [1] }',
    'capabilityGrants:\n  - { id: m10.source_return, evidenceRefs: [1] }',
    'capabilityGrants:\n  - { id: m10.source_return }\n  - { id: m10.source_return }',
  ];
  for (const yaml of bad) assert.throws(() => parseFrameContent(frame(base + '\n' + yaml)), /capabilityGrants/, yaml);
});

test('frameReference covers the effective policy view and canonicalizes key order and edge values', () => {
  const raw = frame(base + '\npolicies:\n  - P-ATTN-02');
  const plain = parseFrameContent(raw);
  const active = parseFrameContent(raw);
  const retired = parseFrameContent(raw);
  Object.defineProperty(active, POLICY_ACTIVE_IDS, { value: new Set(['P-ATTN-02']), enumerable: false });
  Object.defineProperty(retired, POLICY_ACTIVE_IDS, { value: new Set<string>(), enumerable: false });
  assert.equal(frameReference(plain).hash, frameReference(active).hash, 'without a library view the confirmed implemented policy is effective');
  assert.notEqual(frameReference(active).hash, frameReference(retired).hash, 'retiring the effective policy changes the identity without editing the Frame file');
  assert.equal(frameReference(active).domain, 'work');
  assert.equal(frameReference(active).version, 1);
  assert.match(frameReference(active).hash, /^[0-9a-f]{64}$/);

  const reordered = parseFrameContent(raw);
  reordered.raw = Object.fromEntries(Object.entries(reordered.raw).reverse());
  assert.equal(frameReference(reordered).hash, frameReference(plain).hash, 'YAML key order is not a semantic Frame change');

  const nanFrame = { ...plain, raw: { ...plain.raw, unknownNumber: Number.NaN } };
  const nullFrame = { ...plain, raw: { ...plain.raw, unknownNumber: null } };
  const infiniteFrame = { ...plain, raw: { ...plain.raw, unknownNumber: Number.POSITIVE_INFINITY } };
  assert.notEqual(frameReference(nanFrame).hash, frameReference(nullFrame).hash, 'NaN and null are distinct contract values');
  assert.notEqual(frameReference(infiniteFrame).hash, frameReference(nullFrame).hash);
  assert.notEqual(frameReference(nanFrame).hash, frameReference(infiniteFrame).hash);
});

test('frameReference hash detects capability grant changes and provenance metadata', () => {
  const plain = parseFrameContent(frame(base));
  const granted = parseFrameContent(frame(base + '\ncapabilityGrants:\n  - { id: m10.source_return }'));
  const grantedWithOwner = parseFrameContent(frame(base + '\ncapabilityGrants:\n  - { id: m10.source_return, grantedBy: owner }'));
  assert.notEqual(frameReference(plain).hash, frameReference(granted).hash, 'adding a grant changes the Frame identity');
  assert.notEqual(frameReference(granted).hash, frameReference(grantedWithOwner).hash, 'grant provenance is part of the contract');
  const manual = { ...plain, capabilityGrants: [{ id: 'm10.source_return' }] };
  assert.notEqual(frameReference(manual).hash, frameReference(plain).hash, 'semantic grant field is covered even without raw YAML');
  assert.equal(frameReference(parseFrameContent(frame(base + '\ncapabilityGrants:\n  - { id: m10.source_return }'))).hash, frameReference(granted).hash);
});
