import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { frictionCardFileName, syncFrictionCardOutbox } from './friction-cards.js';
import type { FrictionFeed } from './friction-feed.js';

const candidate = {
  id: 'friction:fallback:attn_unready', kind: 'repeated_fallback' as const,
  title: '反复的模型未就绪回退（Judge/Prepare 未配置）', frequency: 42,
  firstAt: '2026-12-28T14:52:14.005Z', lastAt: '2026-12-29T10:43:02.265Z',
  evidence: ['allocation request r1 · attn_unready · reason · 2026-12-28T14:52:14.005Z'],
  attentionCost: '定性成本', risk: '定性风险', minimalVerification: ['核对就绪状态'], suggestedAction: '形成候选，不改权限',
};

function feed(scannedAt: string, candidates: FrictionFeed['candidates']): FrictionFeed {
  return { scannedAt, readOnly: true, windowDays: 7, staleAfterMinutes: 30, candidates };
}

test('Friction Card outbox writes deterministic cards, preserves createdAt, and retains stale cards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-friction-cards-'));
  const first = syncFrictionCardOutbox(feed('2026-12-30T00:00:00.000Z', [candidate]), dir);
  const fileName = frictionCardFileName(candidate.id);
  assert.deepEqual(first.written, [fileName]);
  assert.deepEqual(first.unchanged, []);
  assert.deepEqual(first.retained, []);
  const cardPath = join(dir, fileName);
  const card = JSON.parse(readFileSync(cardPath, 'utf8'));
  assert.equal(card.schemaVersion, 1);
  assert.equal(card.source, 'friction-feed');
  assert.equal(card.status, 'candidate');
  assert.equal(card.id, candidate.id);
  assert.equal(card.frequency, 42);
  assert.equal(card.createdAt, '2026-12-30T00:00:00.000Z');
  assert.equal(card.updatedAt, '2026-12-30T00:00:00.000Z');
  assert.deepEqual(card.evidence, candidate.evidence);
  const later = syncFrictionCardOutbox(feed('2026-12-30T01:00:00.000Z', [{ ...candidate, frequency: 43 }]), dir);
  assert.deepEqual(later.written, [fileName]);
  const updated = JSON.parse(readFileSync(cardPath, 'utf8'));
  assert.equal(updated.frequency, 43);
  assert.equal(updated.createdAt, '2026-12-30T00:00:00.000Z', 'first-seen time is preserved across scans');
  assert.equal(updated.updatedAt, '2026-12-30T01:00:00.000Z');
  const identical = syncFrictionCardOutbox(feed('2026-12-30T01:00:00.000Z', [{ ...candidate, frequency: 43 }]), dir);
  assert.deepEqual(identical.written, []);
  assert.deepEqual(identical.unchanged, [fileName]);
  const stale = syncFrictionCardOutbox(feed('2026-12-30T02:00:00.000Z', []), dir);
  assert.deepEqual(stale.written, []);
  assert.deepEqual(stale.retained, [fileName], 'cards absent from the current feed stay in the review outbox');
  assert.equal(JSON.parse(readFileSync(cardPath, 'utf8')).updatedAt, '2026-12-30T01:00:00.000Z');
});

test('Friction Card outbox fails closed on a malformed existing card and never overwrites it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-friction-cards-bad-'));
  const fileName = frictionCardFileName(candidate.id);
  const path = join(dir, fileName);
  writeFileSync(path, '{not valid json', 'utf8');
  assert.throws(() => syncFrictionCardOutbox(feed('2026-12-30T00:00:00.000Z', [candidate]), dir));
  assert.equal(readFileSync(path, 'utf8'), '{not valid json');
});

test('Friction Card outbox rejects schema-invalid existing cards but preserves human-reviewed cards', () => {
  const variants = [
    '{}', '[]', '"x"', '{"createdAt":123}',
    JSON.stringify({ schemaVersion: 1, source: 'friction-feed', id: candidate.id, status: 'candidate' }),
    JSON.stringify({ schemaVersion: 1, source: 'friction-feed', id: 'other-id', status: 'candidate', createdAt: '2026-12-30T00:00:00.000Z' }),
  ];
  for (const text of variants) {
    const dir = mkdtempSync(join(tmpdir(), 'hozo-friction-cards-schema-'));
    const path = join(dir, frictionCardFileName(candidate.id));
    writeFileSync(path, text, 'utf8');
    assert.throws(() => syncFrictionCardOutbox(feed('2026-12-30T00:00:00.000Z', [candidate]), dir), /invalid Friction Card outbox file/);
    assert.equal(readFileSync(path, 'utf8'), text, 'schema-invalid card is not overwritten');
  }
  const dir = mkdtempSync(join(tmpdir(), 'hozo-friction-cards-reviewed-'));
  const fileName = frictionCardFileName(candidate.id);
  const path = join(dir, fileName);
  syncFrictionCardOutbox(feed('2026-12-29T00:00:00.000Z', [candidate]), dir);
  const reviewed = { ...JSON.parse(readFileSync(path, 'utf8')), status: 'reviewed', title: 'human-reviewed card' };
  writeFileSync(path, JSON.stringify(reviewed), 'utf8');
  const result = syncFrictionCardOutbox(feed('2026-12-30T00:00:00.000Z', [candidate]), dir);
  assert.deepEqual(result.written, []);
  assert.deepEqual(result.unchanged, [fileName]);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), reviewed, 'a human-changed status is never overwritten');
});

test('Friction Card file names are path-safe and collision-resistant', () => {
  const a = frictionCardFileName('a:b');
  const b = frictionCardFileName('a-b');
  assert.notEqual(a, b);
  for (const name of [a, frictionCardFileName('../../etc/passwd'), frictionCardFileName('')]) {
    assert.equal(/[\\/]/.test(name), false);
    assert.ok(name.endsWith('.json'));
  }
});
