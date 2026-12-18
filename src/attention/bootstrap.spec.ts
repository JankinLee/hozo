import { useReadyTestModel } from './test-ready-model.js';
useReadyTestModel();
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureFrame, frameTemplate, isBootstrapFrame, repairFirstRunFramePolicies, writeFrame } from './bootstrap.js';
import { loadFrame, updateFrameContent } from './frame.js';
import { DEFAULT_POLICY_IDS, ensurePolicyLibrary, loadPolicies } from './policy.js';
import { Ledger } from './ledger.js';
import { ingestRequest } from './ingest.js';
import { surfacePayload } from './ui-read-model.js';
import { decideAllocation } from './autonomy-decision.js';
import { describeCapabilities } from './core/autonomy.js';
import type { AttentionRequest, JudgeSnapshot } from './core/types.js';
const outcomeJudge: JudgeSnapshot = {
  class: 'outcome', priority: 1, kind: 'status',
  v: { disagreement: 0.1, monitor: 0.5, option: 0.1, risk: 0.1 }, form: 'defer', rationale: 'llm judged outcome',
};
// Remove the policies block from the CURRENT template to replay a frame written by the old first-run template.
function oldFirstRunFrame(seed: Parameters<typeof frameTemplate>[0] = {}): string {
  const text = frameTemplate(seed);
  const old = text.replace(/\npolicies:\n(?:  - P-ATTN-\d+\n)+/, '\n');
  if (old.includes('policies:')) throw new Error('failed to strip policies from template');
  return old;
}

test('first-run frame confirms the default policies and a clean profile gets the default policy library', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-bootstrap-defaults-'));
  const path = join(dir, 'frames', 'work.md');
  const first = ensureFrame(path);
  assert.equal(first.created, true);
  assert.equal(first.policyLibraryCreated, true);
  assert.equal(existsSync(join(dir, 'policies.yaml')), true);
  const frame = loadFrame(path);
  assert.deepEqual(frame.raw.policies, [...DEFAULT_POLICY_IDS]);
  assert.equal(frame.autonomy?.level, 3, 'first-run frame explicitly grants the highest default autonomy level');
  assert.deepEqual(frame.autonomy?.actionGrants ?? [], [], 'bounded_act still has no action grants by default');
  const caps = describeCapabilities(frame);
  assert.deepEqual(caps.filter(c => c.granted).map(c => c.id).sort(), ['low_risk_decide', 'prepare_context', 'reject_pseudo', 'self_heal']);
  assert.equal(caps.find(c => c.id === 'bounded_act')?.granted, false, 'bounded_act needs an exact actionGrant');
  const library = loadPolicies(join(dir, 'policies.yaml'));
  assert.deepEqual(library.policies.map(p => p.id), [...DEFAULT_POLICY_IDS]);
  assert.equal(library.status, 'active');
  assert.ok(library.invariants.length > 0);
  // The default frame written after setup (writeFrame) still confirms the same policies and default level.
  writeFrame(path, { goal: 'g', doneWhen: 'd', never: ['noise'] });
  assert.deepEqual(loadFrame(path).raw.policies, [...DEFAULT_POLICY_IDS]);
  assert.equal(loadFrame(path).autonomy?.level, 3);
});

test('fresh profile: no LLM judge presents an outcome to the human; a trusted LLM outcome may absorb', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-bootstrap-default-level3-'));
  const path = join(dir, 'frames', 'work.md');
  ensureFrame(path);
  const frame = loadFrame(path);
  assert.equal(frame.autonomy?.level, 3);
  assert.deepEqual(frame.autonomy?.actionGrants ?? [], []);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const outcome: AttentionRequest = { id: 'outcome-default-l3', source: 'dsh', summary: '构建完成，结果回报', class: 'outcome', priority: 1 };
  const res = await ingestRequest(outcome, frame, ledger);
  assert.equal(res.kind, 'ingested');
  if (res.kind !== 'ingested') return;
  assert.equal(res.allocation.disposition, 'accept');
  assert.equal(res.allocation.visibility, 'surfaced');
  assert.equal(res.allocation.reason, 'outcome unjudged: present for human');
  assert.equal(res.allocation.autonomy, undefined, 'low_risk_decide is not exercised without a judge');
  const surface = surfacePayload(ledger, frame);
  assert.equal(surface.groups.find(g => g.id === 'handled')!.items.some((i: any) => i.id === outcome.id), false);
  const judged = decideAllocation({ request: outcome, frame, events: ledger.all(), judged: outcomeJudge, now: new Date() });
  assert.equal(judged.allocation.disposition, 'absorb');
  assert.equal(judged.allocation.visibility, 'absorbed');
  assert.equal(judged.allocation.autonomy?.capability, 'low_risk_decide');
  assert.equal(judged.allocation.autonomy?.allowed, true);
});

test('fresh profile: level 2 + default frame permits low_risk_decide; absorb needs a trusted LLM outcome', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-bootstrap-outcome-'));
  const path = join(dir, 'frames', 'work.md');
  ensureFrame(path);
  // Any level is allowed in either direction (2026-12-17): lower the default 3 to 1 then 2 explicitly.
  writeFileSync(path, updateFrameContent(readFileSync(path, 'utf8'), { autonomy: { level: 1 } }));
  writeFileSync(path, updateFrameContent(readFileSync(path, 'utf8'), { autonomy: { level: 2 } }));
  const frame = loadFrame(path);
  assert.equal(frame.autonomy?.level, 2);
  assert.deepEqual(frame.raw.policies, [...DEFAULT_POLICY_IDS]);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const outcome: AttentionRequest = { id: 'outcome-fresh-1', source: 'dsh', summary: '构建完成，结果回报', class: 'outcome', priority: 1 };
  const result = await ingestRequest(outcome, frame, ledger);
  assert.equal(result.kind, 'ingested');
  if (result.kind !== 'ingested') return;
  assert.equal(result.allocation.disposition, 'accept');
  assert.equal(result.allocation.visibility, 'surfaced');
  assert.equal(result.allocation.reason, 'outcome unjudged: present for human');
  const surface = surfacePayload(ledger, frame);
  assert.equal(surface.groups.find(g => g.id === 'handled')!.items.some((i: any) => i.id === outcome.id), false);
  const judged = decideAllocation({ request: outcome, frame, events: ledger.all(), judged: outcomeJudge, now: new Date('2026-12-17T03:00:00Z') });
  assert.equal(judged.allocation.disposition, 'absorb');
  assert.equal(judged.allocation.visibility, 'absorbed');
  assert.equal(judged.allocation.autonomy?.capability, 'low_risk_decide');
  assert.equal(judged.allocation.autonomy?.allowed, true);
  assert.equal(judged.allocation.reason, 'outcome absorbed');
});

test('repair adds default policies to an old first-run frame, backs up the original and keeps the goal byte-identical', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-bootstrap-repair-'));
  mkdirSync(join(dir, 'frames'), { recursive: true });
  const path = join(dir, 'frames', 'work.md');
  const seed = { goal: '在 真实请求 里只留重要事项', doneWhen: '最重要的事在窗口内被确认', never: ['未 @ 我 的群消息'] };
  const before = oldFirstRunFrame(seed);
  // Simulate the post-setup v4 profile: autonomy is already granted but the policies list is absent.
  const v1 = updateFrameContent(before, { autonomy: { level: 1 } });
  const v2 = updateFrameContent(v1, { autonomy: { level: 2 } });
  writeFileSync(path, v2);
  const pre = loadFrame(path);
  assert.equal(pre.raw.policies, undefined);
  assert.equal(pre.autonomy?.level, 2);
  const result = ensureFrame(path);
  assert.equal(result.created, false);
  assert.equal(result.repaired, true);
  assert.ok(result.backupPath && existsSync(result.backupPath));
  assert.equal(readFileSync(result.backupPath!, 'utf8'), v2);
  const after = loadFrame(path);
  assert.deepEqual(after.raw.policies, [...DEFAULT_POLICY_IDS]);
  assert.deepEqual(after.goal, pre.goal);
  assert.equal(after.autonomy?.level, 2);
  assert.equal(after.version, pre.version + 1);
  const repairOutcome: AttentionRequest = { id: 'after-repair-outcome', source: 'dsh', summary: '结果回报', class: 'outcome', priority: 1 };
  const dry = decideAllocation({ request: repairOutcome, frame: after, events: [], now: new Date('2026-12-17T03:00:00Z') });
  assert.equal(dry.allocation.disposition, 'accept');
  assert.equal(dry.allocation.reason, 'outcome unjudged: present for human');
  const dryJudged = decideAllocation({ request: repairOutcome, frame: after, events: [], judged: outcomeJudge, now: new Date('2026-12-17T03:00:00Z') });
  assert.equal(dryJudged.allocation.disposition, 'absorb');
  assert.equal(dryJudged.allocation.autonomy?.allowed, true);
  // Idempotent: a second start repairs nothing and writes no new backup.
  const backups = readdirSync(join(dir, 'frames')).filter(n => n.includes('.bak-'));
  assert.equal(backups.length, 1);
  const again = ensureFrame(path);
  assert.equal(again.repaired, undefined);
  assert.equal(readdirSync(join(dir, 'frames')).filter(n => n.includes('.bak-')).length, 1);
});

test('repair also covers sibling first-run domain frames in the same frames directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-bootstrap-domains-'));
  mkdirSync(join(dir, 'frames'), { recursive: true });
  const workPath = join(dir, 'frames', 'work.md');
  const personalPath = join(dir, 'frames', 'personal.md');
  writeFileSync(workPath, oldFirstRunFrame({ goal: 'work goal', doneWhen: 'work done', bootstrap: false }));
  writeFileSync(personalPath, oldFirstRunFrame({ goal: 'personal goal', doneWhen: 'personal done', bootstrap: false }));
  const result = ensureFrame(workPath);
  assert.equal(result.repaired, true);
  for (const p of [workPath, personalPath]) {
    assert.deepEqual(loadFrame(p).raw.policies, [...DEFAULT_POLICY_IDS]);
    assert.equal(readdirSync(join(dir, 'frames')).filter(n => n.startsWith(p.split(/[\\/]/).pop()! + '.bak-')).length, 1);
  }
  assert.match(JSON.stringify(loadFrame(personalPath).goal), /personal goal/);
});
test('repair skips custom frames, explicit policy lists, and never overwrites an existing library', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-bootstrap-skip-'));
  mkdirSync(join(dir, 'frames'), { recursive: true });
  // 1) non-first-run custom frame without policies is left alone
  const customPath = join(dir, 'frames', 'custom.md');
  const custom = oldFirstRunFrame({ goal: 'custom goal', doneWhen: 'custom done', bootstrap: false }).replace('# Work Frame — first run', '# My own Frame');
  writeFileSync(customPath, custom);
  const customResult = repairFirstRunFramePolicies(customPath);
  assert.equal(customResult.repaired, false);
  assert.equal(loadFrame(customPath).raw.policies, undefined);
  // 2) an explicit empty policies list is authoritative and is not filled in
  const explicitPath = join(dir, 'frames', 'explicit.md');
  writeFileSync(explicitPath, updateFrameContent(oldFirstRunFrame({ goal: 'g', doneWhen: 'd', bootstrap: false }), { policies: [] }));
  assert.equal(repairFirstRunFramePolicies(explicitPath).repaired, false);
  assert.deepEqual(loadFrame(explicitPath).raw.policies, []);
  // 3) existing policies.yaml is never overwritten
  const libPath = join(dir, 'policies.yaml');
  writeFileSync(libPath, 'version: 9\nasOf: 2026-01-01\nstatus: active\npolicies: []\ninvariants: []\nconstitutional: []\n');
  assert.equal(ensurePolicyLibrary(libPath).created, false);
  assert.match(readFileSync(libPath, 'utf8'), /version: 9/);
});


test('ensureFrame creates an active, loadable frame once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-bootstrap-'));
  const path = join(dir, 'frames', 'work.md');
  const first = ensureFrame(path);
  assert.equal(first.created, true);
  const frame = loadFrame(path);
  assert.equal(frame.status, 'active');
  assert.ok(frame.never.length > 0);
  assert.ok(frame.windows.length > 0);
  assert.equal(ensureFrame(path).created, false);
});

test('writeFrame applies seed and clears bootstrap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-bootstrap-'));
  const path = join(dir, 'frames', 'work.md');
  ensureFrame(path);
  assert.equal(isBootstrapFrame(loadFrame(path)), true);
  writeFrame(path, { goal: 'Ship Hozo', doneWhen: 'install and act', never: ['noise', '@all'] });
  const frame = loadFrame(path);
  assert.equal(isBootstrapFrame(frame), false);
  assert.deepEqual(frame.never, ['noise', '@all']);
  assert.match(JSON.stringify(frame.goal), /Ship Hozo/);
});