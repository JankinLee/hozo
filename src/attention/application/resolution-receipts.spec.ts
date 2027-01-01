import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { CLAUDE_QUESTION_ANSWER_TTL_MS, RESOLUTION_ACK_TIMEOUT_MS, settleSubmittedResolutionFromAck, sweepSubmittedResolutions } from './resolution-receipts.js';
import type { LedgerEvent, ResolutionRecord } from '../core/types.js';

function tempLedger() {
  return new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-resolution-receipts-')), 'l.jsonl'));
}
function resolution(id: string, at: string, partial: Partial<ResolutionRecord> = {}): ResolutionRecord {
  return {
    id, requestId: 'req-' + id, verb: 'allow_once', by: 'user', capability: 'dsh.approval', status: 'submitted',
    attempt: 1, idempotencyKey: 'req-' + id + ':allow_once:1', at,
    receipt: { at, source: 'dsh', outcome: 'allowed-once', detail: 'test receipt' },
    ...partial,
  };
}
function latestResolution(ledger: Ledger, id: string): ResolutionRecord | undefined {
  return [...ledger.all()].reverse().find((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.id === id)?.resolution;
}

test('durable source ack settles a submitted resolution from the ledger, rejects mismatches, and is idempotent', () => {
  const ledger = tempLedger();
  const at = new Date().toISOString();
  ledger.append({ kind: 'resolution', at, resolution: resolution('res-durable', at) });
  assert.equal(settleSubmittedResolutionFromAck(ledger, { resolutionId: 'res-durable', outcome: 'rejected', capabilities: ['dsh.approval'] }).ok, false);
  assert.equal(settleSubmittedResolutionFromAck(ledger, { resolutionId: 'res-durable', outcome: 'allowed-once', capabilities: ['dsh.question'] }).ok, false);
  assert.equal(latestResolution(ledger, 'res-durable')?.status, 'submitted', 'bad ack must not settle');
  const ok = settleSubmittedResolutionFromAck(ledger, { resolutionId: 'res-durable', outcome: 'allowed-once', capabilities: ['dsh.approval'] });
  assert.equal(ok.ok, true);
  const settled = latestResolution(ledger, 'res-durable');
  assert.equal(settled?.status, 'succeeded');
  assert.ok(settled?.settledAt);
  assert.equal(settled?.receipt?.outcome, 'allowed-once');
  assert.equal(settled?.receipt?.at, settled?.settledAt);
  assert.equal(settled?.capability, 'dsh.approval', 'capability survives the durable settle');
  const count = ledger.all().length;
  const again = settleSubmittedResolutionFromAck(ledger, { resolutionId: 'res-durable', outcome: 'allowed-once', capabilities: ['dsh.approval'] });
  assert.equal(again.ok, true);
  assert.equal(again.idempotent, true);
  assert.equal(ledger.all().length, count, 'replayed ack does not append');
  assert.equal(settleSubmittedResolutionFromAck(ledger, { resolutionId: 'missing', outcome: 'allowed-once' }).ok, false);
});

test('sweep times out stale submitted resolutions while leaving fresh, live and already-settled records alone', () => {
  const ledger = tempLedger();
  const now = Date.parse('2026-12-29T00:00:00.000Z');
  const oldAt = new Date(now - RESOLUTION_ACK_TIMEOUT_MS - 1000).toISOString();
  const freshAt = new Date(now - 1000).toISOString();
  for (const [id, at, partial] of [
    ['old', oldAt, {}],
    ['fresh', freshAt, {}],
    ['live', oldAt, {}],
    ['already', oldAt, { status: 'succeeded', settledAt: oldAt }],
  ] as Array<[string, string, Partial<ResolutionRecord>]>) {
    ledger.append({ kind: 'resolution', at, resolution: resolution(id, at, partial) });
  }
  assert.equal(sweepSubmittedResolutions(ledger, now, { skipIds: ['live'] }), 1);
  const old = latestResolution(ledger, 'old');
  assert.equal(old?.status, 'timeout');
  assert.equal(old?.error, 'source acknowledgement timeout');
  assert.equal(old?.settledAt, new Date(now).toISOString());
  assert.equal(old?.receipt?.outcome, 'allowed-once', 'timeout preserves the submitted receipt outcome');
  assert.equal(latestResolution(ledger, 'fresh')?.status, 'submitted');
  assert.equal(latestResolution(ledger, 'live')?.status, 'submitted', 'live timer owner is skipped');
  assert.equal(latestResolution(ledger, 'already')?.status, 'succeeded');
  assert.equal(sweepSubmittedResolutions(ledger, now, { skipIds: ['live'] }), 0, 'sweep is idempotent');
});

test('an acknowledgement after the timeout window is rejected and persists timeout instead of leaving submitted', () => {
  const ledger = tempLedger();
  const now = Date.parse('2026-12-29T00:00:00.000Z');
  const oldAt = new Date(now - RESOLUTION_ACK_TIMEOUT_MS - 1).toISOString();
  ledger.append({ kind: 'resolution', at: oldAt, resolution: resolution('late', oldAt) });
  const late = settleSubmittedResolutionFromAck(ledger, { resolutionId: 'late', outcome: 'allowed-once', capabilities: ['dsh.approval'], nowMs: now });
  assert.equal(late.ok, false);
  assert.equal(late.error, 'source acknowledgement timeout');
  assert.equal(latestResolution(ledger, 'late')?.status, 'timeout');
  assert.equal(settleSubmittedResolutionFromAck(ledger, { resolutionId: 'late', outcome: 'allowed-once', capabilities: ['dsh.approval'], nowMs: now }).ok, false);
});

test('durable DSH ack of an M10 return requires feedbackInjected and records delivered/sourceAck', () => {
  const ledger = tempLedger();
  const at = new Date().toISOString();
  const submitted = resolution('res-m10-durable', at, {
    verb: 'reject', capability: 'dsh.approval',
    receipt: { at, source: 'dsh', outcome: 'rejected', detail: 'dsh approval/request answerer' },
    authorization: { level: 2, capability: 'm10.source_return', allowed: true },
    idempotencyKey: 'req-res-m10-durable:reject:1',
    m10Feedback: { channel: 'dsh.agent_inject', textSha256: 'abc', state: 'pending' },
  });
  ledger.append({ kind: 'resolution', at, resolution: submitted });
  const missing = settleSubmittedResolutionFromAck(ledger, { resolutionId: 'res-m10-durable', outcome: 'rejected', capabilities: ['dsh.approval'] });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'M10 feedback injection receipt required');
  assert.equal(latestResolution(ledger, 'res-m10-durable')?.status, 'submitted', 'no success without the injection receipt after a restart');
  assert.equal(latestResolution(ledger, 'res-m10-durable')?.m10Feedback?.state, 'pending');
  const before = ledger.all().length;
  const ok = settleSubmittedResolutionFromAck(ledger, { resolutionId: 'res-m10-durable', outcome: 'rejected', capabilities: ['dsh.approval'], feedbackInjected: true });
  assert.equal(ok.ok, true);
  const settled = latestResolution(ledger, 'res-m10-durable');
  assert.equal(settled?.status, 'succeeded');
  assert.equal(settled?.m10Feedback?.state, 'delivered');
  assert.equal(settled?.m10Feedback?.sourceAck, true);
  assert.ok(settled?.m10Feedback?.at);
  assert.equal(ledger.all().length, before + 1);
  const again = settleSubmittedResolutionFromAck(ledger, { resolutionId: 'res-m10-durable', outcome: 'rejected', capabilities: ['dsh.approval'], feedbackInjected: true });
  assert.equal(again.ok, true);
  assert.equal(again.idempotent, true);
  assert.equal(ledger.all().length, before + 1, 'replayed ack does not append');
});

test('Claude question submitted is skipped while its answer map is live; after TTL cleanup the sweep times out and never succeeds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-question-receipt-'));
  try {
    const ledger = new Ledger(join(dir, 'l.jsonl'));
    const at = '2026-12-29T00:00:00.000Z';
    ledger.append({ kind: 'resolution', at, resolution: resolution('res-claude-q', at, {
      capability: 'claude.question', verb: 'answer', receipt: undefined, idempotencyKey: 'req-res-claude-q:answer:1',
      choice: { questionCount: 1, customCount: 0, choiceDiffered: false },
    }) });
    const pastAckTimeout = Date.parse(at) + RESOLUTION_ACK_TIMEOUT_MS + 1000;
    assert.equal(sweepSubmittedResolutions(ledger, pastAckTimeout, { skipIds: ['res-claude-q'] }), 0, 'live Claude answer mapping resolution is skipped before TTL');
    assert.equal(latestResolution(ledger, 'res-claude-q')?.status, 'submitted');
    const afterTtl = Date.parse(at) + CLAUDE_QUESTION_ANSWER_TTL_MS + 1000;
    assert.equal(sweepSubmittedResolutions(ledger, afterTtl), 1, 'after TTL/map cleanup the stale submitted record times out');
    const timedOut = latestResolution(ledger, 'res-claude-q');
    assert.equal(timedOut?.status, 'timeout');
    assert.equal(timedOut?.receipt, undefined, 'no evidence receipt is fabricated by the sweep');
    assert.equal(settleSubmittedResolutionFromAck(ledger, { resolutionId: 'res-claude-q', outcome: 'tool_executed', capabilities: ['claude.question'], nowMs: afterTtl }).ok, false);
    assert.equal(latestResolution(ledger, 'res-claude-q')?.status, 'timeout', 'a generic ack cannot upgrade a Claude question');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
