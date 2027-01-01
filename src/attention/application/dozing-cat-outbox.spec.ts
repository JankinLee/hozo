import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { FrictionCard } from './friction-cards.js';
import { buildDozingCatOutboxEntry, dozingCatOutboxFileName, isDozingCatOutboxEntry, listDozingCatOutbox, syncDozingCatOutbox } from './dozing-cat-outbox.js';

const card: FrictionCard = {
  schemaVersion: 1, source: 'friction-feed', status: 'candidate', id: 'friction:fallback:attn_unready',
  kind: 'repeated_fallback', title: '反复的模型未就绪回退（Judge/Prepare 未配置）', frequency: 42,
  firstAt: '2026-12-28T14:52:14.005Z', lastAt: '2026-12-29T10:43:02.265Z',
  evidence: ['allocation request dsh:session-SECRET-123 · attn_unready · reason · 2026-12-28T14:52:14.005Z', '/home/alice/private/repo'],
  attentionCost: '定性成本', risk: '定性风险', minimalVerification: ['核对就绪状态'], suggestedAction: '形成候选，不自动改权限',
  createdAt: '2026-12-29T23:00:00.000Z', updatedAt: '2026-12-29T23:00:00.000Z',
};

test('Dozing-cat outbox entry is a sanitized, provenance-bearing pending candidate', () => {
  const entry = buildDozingCatOutboxEntry(card, { at: '2026-12-30T00:00:00.000Z' });
  assert.equal(entry.id, 'dozing-cat-outbox:' + card.id);
  assert.equal(entry.status, 'pending');
  assert.equal(entry.frictionCardId, card.id);
  assert.equal(entry.frequency, 42);
  assert.match(entry.summary, /42 次/);
  assert.match(entry.summary, /不自动写入 Dozing-cat/);
  assert.deepEqual(entry.relatedCards, ['dc-friction-as-signal', 'dc-automation-pipeline', 'dc-decision-first', 'dc-hook-observability']);
  assert.deepEqual(entry.review, { status: 'pending', reviewedBy: null, reviewedAt: null, decision: null });
  assert.deepEqual(entry.provenance, { host: 'hozo', frictionCardId: card.id });
  const serialized = JSON.stringify(entry);
  assert.equal(serialized.includes('SECRET-123'), false, 'raw request id never leaves the local card');
  assert.equal(serialized.includes('/home/alice'), false, 'raw path never leaves the local card');
  assert.equal(serialized.includes('allocation request'), false, 'raw evidence lines are not copied');
  assert.equal('evidence' in entry, false, 'the outbox entry has no evidence field');
});

test('Dozing-cat outbox sync preserves createdAt, updates pending entries, and keeps reviewed entries untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dozing-outbox-'));
  const first = syncDozingCatOutbox(buildDozingCatOutboxEntry(card, { at: '2026-12-30T00:00:00.000Z' }), dir);
  assert.equal(first.written, true);
  assert.equal(first.unchanged, false);
  const fileName = dozingCatOutboxFileName(first.entry.id);
  assert.equal(first.path, join(dir, fileName));
  const later = syncDozingCatOutbox(buildDozingCatOutboxEntry({ ...card, frequency: 43 }, { at: '2026-12-30T01:00:00.000Z' }), dir);
  assert.equal(later.written, true);
  assert.equal(later.entry.createdAt, '2026-12-30T00:00:00.000Z');
  assert.equal(later.entry.updatedAt, '2026-12-30T01:00:00.000Z');
  assert.equal(JSON.parse(readFileSync(first.path, 'utf8')).frequency, 43);
  const identical = syncDozingCatOutbox(buildDozingCatOutboxEntry({ ...card, frequency: 43 }, { at: '2026-12-30T01:00:00.000Z' }), dir);
  assert.equal(identical.written, false);
  assert.equal(identical.unchanged, true);
  const reviewed = { ...JSON.parse(readFileSync(first.path, 'utf8')), status: 'accepted', review: { status: 'accepted', reviewedBy: 'owner', reviewedAt: '2026-12-30T02:00:00.000Z', decision: 'accept' } };
  writeFileSync(first.path, JSON.stringify(reviewed), 'utf8');
  const afterReview = syncDozingCatOutbox(buildDozingCatOutboxEntry({ ...card, frequency: 44 }, { at: '2026-12-30T03:00:00.000Z' }), dir);
  assert.equal(afterReview.written, false);
  assert.equal(afterReview.unchanged, true);
  assert.deepEqual(JSON.parse(readFileSync(first.path, 'utf8')), reviewed, 'human review state is never overwritten');
});

test('Dozing-cat outbox fails closed on invalid existing entries and lists valid entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dozing-outbox-bad-'));
  const entry = buildDozingCatOutboxEntry(card, { at: '2026-12-30T00:00:00.000Z' });
  const path = join(dir, dozingCatOutboxFileName(entry.id));
  writeFileSync(path, '{}', 'utf8');
  assert.throws(() => syncDozingCatOutbox(entry, dir), /invalid Dozing-cat outbox file/);
  assert.equal(readFileSync(path, 'utf8'), '{}', 'invalid entry is not overwritten');
  assert.throws(() => listDozingCatOutbox(dir), /invalid Dozing-cat outbox file/);
  const empty = mkdtempSync(join(tmpdir(), 'hozo-dozing-outbox-empty-'));
  assert.deepEqual(listDozingCatOutbox(empty), []);
  syncDozingCatOutbox(entry, empty);
  assert.deepEqual(listDozingCatOutbox(empty), [entry]);
});

test('Dozing-cat outbox file names are path-safe and collision-resistant', () => {
  assert.notEqual(dozingCatOutboxFileName('a:b'), dozingCatOutboxFileName('a-b'));
  for (const name of [dozingCatOutboxFileName('../../etc/passwd'), dozingCatOutboxFileName('')]) {
    assert.equal(/[\\/]/.test(name), false);
    assert.ok(name.endsWith('.json'));
  }
});

test('Dozing-cat outbox rejects prototype-key frictionKind values as schema-invalid', () => {
  const base = buildDozingCatOutboxEntry(card, { at: '2026-12-30T00:00:00.000Z' });
  for (const bad of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty', 'bogus']) {
    assert.equal(isDozingCatOutboxEntry({ ...base, frictionKind: bad }), false, bad + ' is not a valid friction kind');
  }
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dozing-outbox-proto-'));
  const path = join(dir, dozingCatOutboxFileName(base.id));
  const text = JSON.stringify({ ...base, frictionKind: 'toString' });
  writeFileSync(path, text, 'utf8');
  assert.throws(() => listDozingCatOutbox(dir), /invalid Dozing-cat outbox file/);
  assert.throws(() => syncDozingCatOutbox(base, dir), /invalid Dozing-cat outbox file/);
  assert.equal(readFileSync(path, 'utf8'), text, 'invalid prototype-key entry is preserved');
});

test('Dozing-cat outbox requires consistent manual-review status, decision and audit fields', () => {
  const pending = buildDozingCatOutboxEntry(card, { at: '2026-12-30T00:00:00.000Z' });
  assert.equal(isDozingCatOutboxEntry(pending), true);
  const reviewedAt = '2026-12-30T02:00:00.000Z';
  const accepted = { ...pending, status: 'accepted', review: { status: 'accepted', reviewedBy: 'owner', reviewedAt, decision: 'accept' } };
  assert.equal(isDozingCatOutboxEntry(accepted), true);
  const rejected = { ...pending, status: 'rejected', review: { status: 'rejected', reviewedBy: 'A_attn (owner directive)', reviewedAt, decision: 'reject' } };
  assert.equal(isDozingCatOutboxEntry(rejected), true);
  for (const [label, bad] of [
    ['status/review mismatch', { ...accepted, status: 'rejected' }],
    ['pending with reviewer', { ...pending, review: { ...pending.review, reviewedBy: 'owner' } }],
    ['pending with decision', { ...pending, review: { ...pending.review, decision: 'accept' } }],
    ['accepted without reviewer', { ...accepted, review: { ...accepted.review, reviewedBy: null } }],
    ['accepted with blank reviewer', { ...accepted, review: { ...accepted.review, reviewedBy: '   ' } }],
    ['accepted with invalid reviewedAt', { ...accepted, review: { ...accepted.review, reviewedAt: 'not-a-date' } }],
    ['accepted with reject decision', { ...accepted, review: { ...accepted.review, decision: 'reject' } }],
    ['rejected with accept decision', { ...rejected, review: { ...rejected.review, decision: 'accept' } }],
    ['unknown status', { ...pending, status: 'archived', review: { ...pending.review, status: 'archived' } }],
  ] as Array<[string, any]>) {
    assert.equal(isDozingCatOutboxEntry(bad), false, label + ' must be rejected by schema validation');
  }
});
