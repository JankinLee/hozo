import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { FrictionCard } from './friction-cards.js';
import { getDozingCatCard } from './dozing-cat-library.js';
import { automationCandidateFileName, buildAutomationCandidates, isAutomationCandidate, listAutomationCandidates, syncAutomationCandidateOutbox } from './automation-candidates.js';

const card: FrictionCard = {
  schemaVersion: 1, source: 'friction-feed', status: 'candidate', id: 'friction:fallback:attn_unready',
  kind: 'repeated_fallback', title: '反复的模型未就绪回退（Judge/Prepare 未配置）', frequency: 42,
  firstAt: '2026-12-28T14:52:14.005Z', lastAt: '2026-12-29T10:43:02.265Z',
  evidence: ['allocation request dsh:session-SECRET-123 · attn_unready · reason · 2026-12-28T14:52:14.005Z', '/home/alice/private'],
  attentionCost: '定性成本', risk: '定性风险', minimalVerification: ['核对就绪状态'], suggestedAction: '形成候选，不自动改权限',
  createdAt: '2026-12-29T23:00:00.000Z', updatedAt: '2026-12-29T23:00:00.000Z',
};

test('repeated-fallback Friction Card yields autonomous watch and owner-confirmed restore candidates with card references', () => {
  const candidates = buildAutomationCandidates(card, { at: '2026-12-30T00:00:00.000Z' });
  assert.equal(candidates.length, 2);
  const watch = candidates.find(c => c.id.endsWith(':fallback-watch'))!;
  const restore = candidates.find(c => c.id.endsWith(':restore-readiness'))!;
  assert.equal(watch.status, 'proposed');
  assert.equal(watch.owner, 'A_attn');
  assert.equal(watch.confirmation.required, false);
  assert.equal(watch.confirmation.status, 'autonomous');
  assert.equal(watch.sourceSideEffect, 'none');
  assert.equal(restore.owner, 'owner');
  assert.equal(restore.confirmation.required, true);
  assert.equal(restore.confirmation.status, 'pending');
  assert.match(restore.executor, /attention\.judge/);
  for (const candidate of candidates) {
    assert.equal(candidate.frictionCardId, card.id);
    assert.ok(candidate.trigger && candidate.executor && candidate.notifier && candidate.degradation && candidate.alert && candidate.idempotency);
    assert.ok(candidate.verifier.length > 0);
    assert.ok(candidate.cardRefs.length > 0);
    for (const ref of candidate.cardRefs) assert.ok(getDozingCatCard(ref), ref + ' must exist in the Dozing-cat library');
  }
  const serialized = JSON.stringify(candidates);
  assert.equal(serialized.includes('SECRET-123'), false, 'raw request id is never copied');
  assert.equal(serialized.includes('/home/alice'), false, 'raw path is never copied');
  assert.equal(serialized.includes('allocation request'), false, 'raw evidence is never copied');
  assert.equal(candidates.every(c => !('evidence' in c)), true, 'no evidence field is emitted');
  assert.deepEqual(buildAutomationCandidates({ ...card, kind: 'repeated_ignore' }), []);
  assert.deepEqual(buildAutomationCandidates({ ...card, id: 'friction:fallback:unknown' }), []);
});

test('automation candidates specialize the restore executor for frame-unready and unjudged-outcome cards', () => {
  const frame = buildAutomationCandidates({ ...card, id: 'friction:fallback:frame_unready' }, { at: '2026-12-30T00:00:00.000Z' });
  const unjudged = buildAutomationCandidates({ ...card, id: 'friction:fallback:outcome_unjudged' }, { at: '2026-12-30T00:00:00.000Z' });
  assert.match(frame.find(c => c.id.endsWith(':restore-readiness'))!.executor, /Frame/);
  assert.match(unjudged.find(c => c.id.endsWith(':restore-readiness'))!.executor, /judge/);
});

test('automation candidate outbox preserves createdAt and human-changed status, and fails closed on bad files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-automation-outbox-'));
  const candidates = buildAutomationCandidates(card, { at: '2026-12-30T00:00:00.000Z' });
  const first = syncAutomationCandidateOutbox(candidates, dir);
  assert.equal(first.written.length, 2);
  assert.equal(first.retained.length, 0);
  const watch = candidates.find(c => c.id.endsWith(':fallback-watch'))!;
  const path = join(dir, automationCandidateFileName(watch.id));
  const laterCandidates = buildAutomationCandidates(card, { at: '2026-12-30T01:00:00.000Z' });
  const second = syncAutomationCandidateOutbox(laterCandidates, dir);
  assert.equal(second.written.length, 2, 'updatedAt changes rewrite proposed candidates');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).createdAt, '2026-12-30T00:00:00.000Z');
  const decided = { ...JSON.parse(readFileSync(path, 'utf8')), status: 'accepted', confirmation: { required: false, status: 'confirmed', reason: 'owner reviewed' } };
  writeFileSync(path, JSON.stringify(decided), 'utf8');
  const third = syncAutomationCandidateOutbox(buildAutomationCandidates(card, { at: '2026-12-30T02:00:00.000Z' }), dir);
  assert.equal(third.written.length, 1);
  assert.equal(third.unchanged.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), decided, 'human-changed status is never overwritten');
  assert.equal(listAutomationCandidates(dir).length, 2);
  const badDir = mkdtempSync(join(tmpdir(), 'hozo-automation-outbox-bad-'));
  const badPath = join(badDir, automationCandidateFileName(watch.id));
  writeFileSync(badPath, '{}', 'utf8');
  assert.throws(() => listAutomationCandidates(badDir), /invalid automation candidate outbox file/);
  assert.throws(() => syncAutomationCandidateOutbox(candidates, badDir), /invalid automation candidate outbox file/);
  assert.equal(readFileSync(badPath, 'utf8'), '{}', 'invalid existing candidate is preserved');
  assert.equal(isAutomationCandidate({ ...watch, confirmation: { required: 'yes' } }), false);
});

test('automation candidate file names are path-safe and collision-resistant', () => {
  assert.notEqual(automationCandidateFileName('a:b'), automationCandidateFileName('a-b'));
  for (const name of [automationCandidateFileName('../../etc/passwd'), automationCandidateFileName('')]) {
    assert.equal(/[\\/]/.test(name), false);
    assert.ok(name.endsWith('.json'));
  }
});
