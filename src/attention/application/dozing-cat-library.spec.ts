import test from 'node:test';
import assert from 'node:assert/strict';
import { DOZING_CAT_LIBRARY, buildDozingCatReviewQueue, getDozingCatCard, listDozingCatCards, listDozingCatReviewQueue, searchDozingCatCards, validateDozingCatIndex } from './dozing-cat-library.js';

test('Dozing-cat local index is read-only, complete, and offline-bundled', () => {
  const lib = DOZING_CAT_LIBRARY;
  assert.equal(lib.readOnly, true);
  assert.equal(lib.library, 'dozing-cat');
  assert.equal(lib.sourceRepo, 'Dozing-cat');
  assert.ok(lib.cards.length >= 6, 'at least six Solution/Constraint Cards');
  const ids = lib.cards.map(c => c.id);
  assert.equal(new Set(ids).size, ids.length, 'card ids are unique');
  for (const id of ['dc-automation-pipeline', 'dc-workflow-sedimentation', 'dc-decision-first', 'dc-friction-as-signal', 'dc-agent-permission-system', 'dc-hook-observability', 'dc-agent-deployment']) {
    assert.ok(ids.includes(id), 'required card present: ' + id);
  }
  assert.ok(lib.cards.some(c => c.kind === 'solution'));
  assert.ok(lib.cards.some(c => c.kind === 'constraint'));
  for (const card of lib.cards) {
    assert.equal(card.source.repository, 'Dozing-cat');
    assert.match(card.source.path, /^wiki\/(patterns|concepts)\/.+\.md$/);
    assert.match(card.source.sha256, /^[0-9a-f]{64}$/, card.id + ' keeps source provenance');
    assert.ok(card.useWhen.length > 0 && card.dontUseWhen.length > 0 && card.constraints.length > 0);
    assert.ok(card.failureModes.length > 0 && card.evidence.caveats.length > 0 && card.hozoUse.length > 0);
    for (const part of [card.parts.trigger, card.parts.executor, card.parts.verifier, card.parts.notifier]) assert.ok(part.trim().length > 0);
    for (const guard of [card.safeguards.degradation, card.safeguards.alert, card.safeguards.idempotency]) assert.ok(guard.trim().length > 0);
    assert.ok(card.evidence.maturity.length > 0);
  }
});

test('Dozing-cat cards cover the required solution and constraint fields', () => {
  const permission = getDozingCatCard('dc-agent-permission-system');
  assert.ok(permission);
  assert.equal(permission.kind, 'constraint');
  assert.equal(permission.source.sourceStatus, 'needs-review');
  assert.match(permission.hozoDisposition?.reason ?? '', /needs-review/);
  assert.match(permission.constraints.join('\n'), /来源权限/);
  const hooks = getDozingCatCard('dc-hook-observability');
  assert.match(hooks?.constraints.join('\n') ?? '', /不能强制/);
  const deployment = getDozingCatCard('dc-agent-deployment');
  assert.equal(deployment?.hozoDisposition?.action, 'narrow');
  assert.match(deployment?.hozoDisposition?.reason ?? '', /长期未被真实/);
  assert.equal(deployment?.source.sourceStatus, 'needs-review');
  const visibleDeploymentContent = JSON.stringify({
    summary: deployment?.summary, useWhen: deployment?.useWhen, dontUseWhen: deployment?.dontUseWhen,
    parts: deployment?.parts, constraints: deployment?.constraints, failureModes: deployment?.failureModes, hozoUse: deployment?.hozoUse,
  });
  assert.equal(/E2B|Docker|共享内核|云端独立内核/.test(visibleDeploymentContent), false, 'narrowed deployment card drops rejected concrete deployment advice');
  assert.equal(getDozingCatCard('dc-does-not-exist'), undefined);
});

test('Dozing-cat list and search are pure in-memory retrieval', () => {
  const all = listDozingCatCards();
  assert.equal(all.length, DOZING_CAT_LIBRARY.cards.length);
  const solutions = listDozingCatCards({ kind: 'solution' });
  const constraints = listDozingCatCards({ kind: 'constraint' });
  assert.ok(solutions.length >= 1 && constraints.length >= 1);
  assert.equal(solutions.length + constraints.length, all.length);
  assert.ok(solutions.every(c => c.kind === 'solution'));
  assert.ok(constraints.every(c => c.kind === 'constraint'));
  assert.deepEqual(searchDozingCatCards('dc-decision-first').map(c => c.id), ['dc-decision-first']);
  assert.deepEqual(searchDozingCatCards('zzz-no-such-card'), []);
  assert.equal(searchDozingCatCards('').length, all.length);
  const friction = searchDozingCatCards('摩擦');
  assert.ok(friction.some(c => c.id === 'dc-friction-as-signal'));
  const scoped = searchDozingCatCards('授权', { kind: 'constraint' });
  assert.ok(scoped.every(c => c.kind === 'constraint'));
});

test('Dozing-cat index validation fails closed on drift', () => {
  const valid = JSON.parse(JSON.stringify(DOZING_CAT_LIBRARY));
  assert.doesNotThrow(() => validateDozingCatIndex(valid));
  const notReadOnly = JSON.parse(JSON.stringify(valid)); notReadOnly.readOnly = false;
  assert.throws(() => validateDozingCatIndex(notReadOnly), /readOnly must be true/);
  const tooFew = JSON.parse(JSON.stringify(valid)); tooFew.cards = tooFew.cards.slice(0, 5);
  assert.throws(() => validateDozingCatIndex(tooFew), /at least 6 cards/);
  const duplicate = JSON.parse(JSON.stringify(valid)); duplicate.cards[1].id = duplicate.cards[0].id;
  assert.throws(() => validateDozingCatIndex(duplicate), /duplicate id/);
  const missingVerifier = JSON.parse(JSON.stringify(valid)); missingVerifier.cards[0].parts.verifier = '';
  assert.throws(() => validateDozingCatIndex(missingVerifier), /parts\.verifier must be a non-empty string/);
  const badKind = JSON.parse(JSON.stringify(valid)); badKind.cards[0].kind = 'note';
  assert.throws(() => validateDozingCatIndex(badKind), /must be solution or constraint/);
});

test('Dozing-cat review queue is read-only, date-based and surfaces invalid reviewAt', () => {
  const cards = DOZING_CAT_LIBRARY.cards;
  const before = JSON.stringify(DOZING_CAT_LIBRARY);
  const upcoming = buildDozingCatReviewQueue(cards, new Date(2027, 0, 6, 12), 7);
  assert.equal(upcoming.length, cards.length);
  assert.ok(upcoming.every(item => item.state === 'upcoming' && item.daysUntil === 7));
  assert.ok(buildDozingCatReviewQueue(cards, new Date(2027, 0, 6, 12), 6).every(item => item.state === 'ok'));
  assert.ok(listDozingCatReviewQueue(new Date(2027, 0, 13, 0, 1), 0).every(item => item.state === 'due' && item.daysUntil === 0));
  assert.ok(listDozingCatReviewQueue(new Date(2027, 0, 20, 0, 1), 0).every(item => item.state === 'due' && item.daysUntil === -7));
  const custom = [
    { ...cards[0], id: 'c-due', review: { ...cards[0].review, reviewAt: '2027-01-01' } },
    { ...cards[0], id: 'c-up', review: { ...cards[0].review, reviewAt: '2027-01-10' } },
    { ...cards[0], id: 'c-ok', review: { ...cards[0].review, reviewAt: '2027-02-20' } },
    { ...cards[0], id: 'c-bad', review: { ...cards[0].review, reviewAt: '2027-02-30' } },
  ];
  const queue = buildDozingCatReviewQueue(custom, new Date(2027, 0, 6, 12), 14);
  assert.deepEqual(queue.map(item => item.id), ['c-due', 'c-up', 'c-ok', 'c-bad']);
  assert.deepEqual(queue.map(item => item.daysUntil), [-5, 4, 45, null]);
  assert.deepEqual(queue.map(item => item.state), ['due', 'upcoming', 'ok', 'invalid']);
  assert.throws(() => buildDozingCatReviewQueue(cards, new Date(2027, 0, 6, 12), -1), /horizon/);
  assert.throws(() => buildDozingCatReviewQueue(cards, new Date(Number.NaN), 7), /valid now/);
  assert.equal(JSON.stringify(DOZING_CAT_LIBRARY), before, 'building the queue never mutates the read-only library');
});
