import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BOUNDED_ACT_CAPABILITIES,
  QUICK_GRANT_CAPABILITIES,
  SOURCE_ACTION_CAPABILITIES,
  SOURCE_ACTION_CONTRACTS,
  isBoundedActCapability,
  isQuickGrantCapability,
  resolutionIdempotencyKey,
  sourceActionContract,
} from './source-action-contract.js';

test('shared source-action contract covers all nine write paths with frozen, honest identities', () => {
  assert.deepEqual([...SOURCE_ACTION_CAPABILITIES], ['dsh.approval', 'dsh.question', 'dsh.reply', 'claude.permission', 'claude.question', 'claude.reply', 'codex.approval', 'codex.question', 'codex.reply']);
  assert.deepEqual(SOURCE_ACTION_CONTRACTS.map(c => c.capability), [...SOURCE_ACTION_CAPABILITIES]);
  assert.equal(Object.isFrozen(SOURCE_ACTION_CONTRACTS), true);
  assert.equal(Object.isFrozen(SOURCE_ACTION_CONTRACTS[0]), true);
  assert.equal(Object.isFrozen(SOURCE_ACTION_CONTRACTS[0].identity), true);
  for (const c of SOURCE_ACTION_CONTRACTS) {
    assert.ok(c.capability.startsWith(c.source + '.'), 'capability id starts with its source');
    // Claude's approval channel is the historical `claude.permission` capability id.
    if (c.capability !== 'claude.permission') assert.equal(c.capability, c.source + '.' + c.action, 'capability id matches source.action');
    else assert.equal(c.action, 'approval');
    assert.ok(c.identity.basis.length > 10, c.capability + ' has an identity basis');
    assert.ok(c.idempotency.transportDedupe.length > 10);
    assert.ok(c.idempotency.retryPolicy.length > 10);
    assert.ok(c.nativeFallback.onTimeoutOrFailure.length > 10);
    assert.ok(c.receipt.proves.length > 10);
    assert.ok(c.receipt.doesNotProve.length > 10);
    assert.equal(sourceActionContract(c.capability), c);
  }
  assert.equal(sourceActionContract('dsh.nope'), undefined);
  assert.equal(sourceActionContract('toString'), undefined);
});

test('identity kinds are honest per source: per-delivery ids are never claimed source-stable', () => {
  const kind = (cap: string) => sourceActionContract(cap)!.identity.kind;
  // DSH approval/question ids and Claude PermissionRequest ids are per-delivery/random.
  assert.equal(kind('dsh.approval'), 'per-delivery');
  assert.equal(kind('dsh.question'), 'per-delivery');
  assert.equal(kind('claude.permission'), 'per-delivery');
  // Claude AskUserQuestion is the one source-stable request identity.
  assert.equal(kind('claude.question'), 'source-stable');
  // Codex approval/question ids are adapter-local hashes, not source ids.
  assert.equal(kind('codex.approval'), 'adapter-local');
  assert.equal(kind('codex.question'), 'adapter-local');
  // Reply ids are minted by Hozo; only DSH receives the replyId as its requestId.
  assert.equal(kind('dsh.reply'), 'hozo-minted');
  assert.equal(kind('claude.reply'), 'hozo-minted');
  assert.equal(kind('codex.reply'), 'hozo-minted');
  assert.match(sourceActionContract('dsh.reply')!.identity.basis, /session\/prompt requestId/);
  assert.match(sourceActionContract('claude.reply')!.identity.basis, /never sent to Claude/);
  assert.match(sourceActionContract('codex.reply')!.identity.basis, /clientUserMessageId/);
  assert.match(sourceActionContract('codex.approval')!.identity.basis, /not source-stable/);
});

test('idempotency key stays an audit-correlation label and preserves the legacy <requestId>:<tag>:1 format', () => {
  for (const c of SOURCE_ACTION_CONTRACTS) assert.equal(c.idempotency.keyRole, 'audit-correlation', c.capability + ' key is audit-only');
  assert.equal(resolutionIdempotencyKey('req-1', 'answer'), 'req-1:answer:1');
  assert.equal(resolutionIdempotencyKey('req-1', 'failed'), 'req-1:failed:1');
  assert.equal(resolutionIdempotencyKey('req-1', 'none'), 'req-1:none:1');
  assert.equal(resolutionIdempotencyKey('req-1', 'allow_once'), 'req-1:allow_once:1');
  assert.equal(resolutionIdempotencyKey('req-1', 'returned_to_source'), 'req-1:returned_to_source:1');
  assert.equal(resolutionIdempotencyKey('req-1', 'answer', 1), 'req-1:answer:1');
  assert.equal(resolutionIdempotencyKey('req-1', 'answer', 3), 'req-1:answer:3');
  // Opaque request ids (colons, unicode, spaces) are preserved verbatim; the helper is not a parser.
  assert.equal(resolutionIdempotencyKey('codex:s1:t1:complete', 'allow_once'), 'codex:s1:t1:complete:allow_once:1');
  assert.equal(resolutionIdempotencyKey('claude-question:s1:toolu_1', 'answer'), 'claude-question:s1:toolu_1:answer:1');
  assert.equal(resolutionIdempotencyKey('req 1', 'answer'), 'req 1:answer:1');
  // The key is not a dedupe key: the same (requestId, tag) intentionally yields the same audit label
  // and the ledger has no uniqueness constraint on it.
  assert.equal(resolutionIdempotencyKey('req-1', 'answer'), resolutionIdempotencyKey('req-1', 'answer'));
});

test('bounded-act / quick-grant whitelist is exactly DSH approval + Claude PermissionRequest; nothing auto', () => {
  assert.deepEqual([...BOUNDED_ACT_CAPABILITIES], ['dsh.approval', 'claude.permission']);
  assert.equal(QUICK_GRANT_CAPABILITIES, BOUNDED_ACT_CAPABILITIES, 'quick-grant and bounded-act share one whitelist');
  for (const c of SOURCE_ACTION_CAPABILITIES) {
    const contract = sourceActionContract(c)!;
    const allowed = c === 'dsh.approval' || c === 'claude.permission';
    assert.equal(contract.authority.userDecision, 'required', c);
    assert.equal(contract.authority.automaticAllowed, false, c + ' is never automatic');
    assert.equal(contract.authority.boundedActAllowed, allowed, c + ' bounded-act whitelist');
    assert.equal(contract.authority.quickGrantAllowed, allowed, c + ' quick-grant whitelist');
    assert.equal(isBoundedActCapability(c), allowed, c + ' helper');
    assert.equal(isQuickGrantCapability(c), allowed, c + ' helper');
  }
  for (const bad of [undefined, null, 42, '', 'dsh.nope', 'codex.approval', 'dsh.question', 'dsh.reply', 'claude.question', 'claude.reply', 'codex.question', 'codex.reply', 'toString', '__proto__']) {
    assert.equal(isBoundedActCapability(bad), false, 'not whitelisted: ' + String(bad));
    assert.equal(isQuickGrantCapability(bad), false, 'not whitelisted: ' + String(bad));
  }
  // The table must never claim any additional bounded/quick capability beyond the production whitelist.
  const bounded = SOURCE_ACTION_CONTRACTS.filter(c => c.authority.boundedActAllowed).map(c => c.capability);
  const quick = SOURCE_ACTION_CONTRACTS.filter(c => c.authority.quickGrantAllowed).map(c => c.capability);
  assert.deepEqual(bounded, [...BOUNDED_ACT_CAPABILITIES]);
  assert.deepEqual(quick, [...BOUNDED_ACT_CAPABILITIES]);
});

test('receipt facts never overclaim delivery/adoption and fallback never invents a decision', () => {
  const byCap = (cap: string) => sourceActionContract(cap)!;
  assert.equal(byCap('dsh.approval').receipt.evidenceKind, 'source-ack');
  assert.equal(byCap('dsh.question').receipt.evidenceKind, 'source-ack');
  assert.equal(byCap('dsh.reply').receipt.evidenceKind, 'turn-end');
  assert.equal(byCap('claude.permission').receipt.evidenceKind, 'hook-response');
  assert.equal(byCap('claude.question').receipt.evidenceKind, 'tool-executed');
  assert.equal(byCap('claude.reply').receipt.evidenceKind, 'validated-run');
  assert.equal(byCap('codex.approval').receipt.evidenceKind, 'item-outcome');
  assert.equal(byCap('codex.question').receipt.evidenceKind, 'request-resolved');
  assert.equal(byCap('codex.reply').receipt.evidenceKind, 'turn-outcome');
  for (const c of SOURCE_ACTION_CONTRACTS) {
    assert.match(c.receipt.doesNotProve, /delivery|adoption|acknowledg/i, c.capability + ' states what evidence does not prove');
    assert.match(c.nativeFallback.onTimeoutOrFailure, /native|unconfirmed|no (auto|second|fallback)|keeps|stays/i, c.capability + ' fallback is explicit');
  }
  assert.match(byCap('dsh.approval').nativeFallback.onTimeoutOrFailure, /handled:false/);
  assert.match(byCap('dsh.approval').nativeFallback.onTimeoutOrFailure, /handled:true.*outcome unavailable/);
  assert.match(byCap('dsh.approval').idempotency.transportDedupe, /up to 3 attempts/);
  assert.match(byCap('dsh.approval').idempotency.transportDedupe, /250ms linear backoff/);
  assert.match(byCap('dsh.approval').idempotency.transportDedupe, /30s ack window/);
  assert.match(byCap('dsh.question').idempotency.transportDedupe, /up to 2 attempts/);
  assert.match(byCap('dsh.question').idempotency.transportDedupe, /200ms backoff/);
  assert.match(byCap('dsh.question').nativeFallback.onTimeoutOrFailure, /handled:true.*outcome unavailable/);
  assert.equal(byCap('dsh.approval').idempotency.retryPolicy.includes('transport-only'), true);
  assert.equal(byCap('dsh.question').idempotency.retryPolicy.includes('transport-only'), true);
  assert.match(byCap('dsh.approval').nativeFallback.onTimeoutOrFailure, /returned_to_source/);
  assert.match(byCap('claude.permission').nativeFallback.onTimeoutOrFailure, /native permission UI/);
  assert.match(byCap('claude.question').nativeFallback.onTimeoutOrFailure, /native permission\/question flow/);
  assert.match(byCap('codex.approval').nativeFallback.onTimeoutOrFailure, /codex-outcome-unconfirmed/);
  assert.match(byCap('codex.question').nativeFallback.onTimeoutOrFailure, /codex-answer-unconfirmed/);
  assert.match(byCap('codex.reply').nativeFallback.onTimeoutOrFailure, /Unconfirmed|unconfirmed/);
  assert.match(byCap('codex.question').receipt.doesNotProve, /adoption/);
  assert.match(byCap('codex.reply').receipt.doesNotProve, /delivery/);
});
