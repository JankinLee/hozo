import test from 'node:test';
import assert from 'node:assert/strict';
import { dozingCatUsageStats } from './dozing-cat-usage.js';
import type { Allocation, AttentionRequest, LedgerEvent, ResolutionRecord } from '../core/types.js';

function req(id: string): AttentionRequest {
  return { id, source: 'test', summary: id, class: 'decide', priority: 2 };
}

function alloc(id: string, disposition: Allocation['disposition'] = 'accept'): Allocation {
  return { requestIds: [id], disposition, release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'test', decidedAt: '2027-01-01T00:00:00.000Z' };
}

test('dozingCatUsageStats preinitializes every known card at zero and never writes anything', () => {
  const stats = dozingCatUsageStats([], ['dc-decision-first', 'dc-workflow-sedimentation']);
  assert.deepEqual(stats.references, []);
  assert.equal(Object.keys(stats.cards).length, 2);
  assert.deepEqual(stats.cards['dc-decision-first'], {
    references: 0, requests: 0, outcomeRequests: 0,
    dispositions: { accept: 0, reject: 0, return: 0, absorb: 0, unknown: 0 },
    states: { open: 0, delivered: 0, deferred: 0, resolved: 0, ignored: 0, unknown: 0 },
    actedRequests: 0, ignoredRequests: 0, archivedRequests: 0,
    resolutions: { none: 0, submitted: 0, succeeded: 0, failed: 0, cancelled: 0, unavailable: 0, timeout: 0, returned_to_source: 0 },
    receipts: { none: 0 },
  });
});

test('dozingCatUsageStats joins prepared card references to request outcomes without claiming adoption', () => {
  const known = ['dc-decision-first', 'dc-workflow-sedimentation', 'dc-agent-permission-system', 'dc-hook-observability'];
  const prepared = (requestId: string, at: string, references: string[]): LedgerEvent => ({
    kind: 'prepared', at, requestId,
    prepared: { requestId, kind: 'decision_brief', content: 'draft', createdAt: at, engine: 'llm', references },
  });
  const events: LedgerEvent[] = [
    { kind: 'request_received', at: 't0', request: req('r1') },
    { kind: 'allocation', at: 't0', allocation: alloc('r1') },
    prepared('r1', '2027-01-01T00:01:00.000Z', ['dc-decision-first', 'dc-decision-first', 'dc-workflow-sedimentation', '']),
    prepared('r1', '2027-01-01T00:02:00.000Z', ['dc-decision-first']),
    { kind: 'acted', at: '2027-01-01T00:03:00.000Z', requestId: 'r1', form: 'now' },
    prepared('r2', '2027-01-01T00:04:00.000Z', ['dc-agent-permission-system', 'dc-unknown-card']),
  ];
  const stats = dozingCatUsageStats(events, known);
  assert.equal(stats.references.length, 4);
  const decision = stats.cards['dc-decision-first'];
  assert.equal(decision.references, 2, 'two prepared events offered the card');
  assert.equal(decision.requests, 1, 'duplicate references in one event and repeat preparation count as one request');
  assert.equal(decision.outcomeRequests, 1);
  assert.equal(decision.lastReferenced, '2027-01-01T00:02:00.000Z');
  assert.equal(decision.states.delivered, 1);
  assert.equal(decision.dispositions.accept, 1);
  assert.equal(decision.actedRequests, 1);
  assert.equal(decision.archivedRequests, 0);
  assert.equal(decision.resolutions.none, 1);
  assert.equal(decision.receipts.none, 1);
  const decisionRow = stats.references.find(row => row.cardId === 'dc-decision-first' && row.requestId === 'r1')!;
  assert.equal(decisionRow.references, 2);
  assert.equal(decisionRow.firstReferenced, '2027-01-01T00:01:00.000Z');
  assert.equal(decisionRow.lastReferenced, '2027-01-01T00:02:00.000Z');
  assert.equal(decisionRow.requestKnown, true);
  assert.equal(decisionRow.acted, true);
  assert.equal(decisionRow.state, 'delivered');
  assert.equal(decisionRow.disposition, 'accept');
  assert.equal(decisionRow.cardKnown, true);
  const workflow = stats.cards['dc-workflow-sedimentation'];
  assert.equal(workflow.references, 1);
  assert.equal(workflow.requests, 1);
  assert.equal(stats.cards['dc-hook-observability'].references, 0, 'unused known cards remain visible at zero');
  const permission = stats.cards['dc-agent-permission-system'];
  assert.equal(permission.references, 1);
  assert.equal(permission.states.unknown, 1);
  assert.equal(permission.dispositions.unknown, 1);
  assert.equal(permission.resolutions.none, 1);
  const unknown = stats.cards['dc-unknown-card'];
  assert.equal(unknown.references, 1);
  assert.equal(unknown.states.unknown, 1);
  assert.equal(stats.references.find(row => row.cardId === 'dc-unknown-card')!.cardKnown, false);
  const r2Permission = stats.references.find(row => row.cardId === 'dc-agent-permission-system')!;
  assert.equal(r2Permission.requestKnown, false);
  assert.equal(r2Permission.state, 'unknown');
  assert.equal(r2Permission.disposition, undefined);
});

test('dozingCatUsageStats maps merged references to the same outcome unit and latest resolution', () => {
  const prepared = (requestId: string, at: string): LedgerEvent => ({
    kind: 'prepared', at, requestId,
    prepared: { requestId, kind: 'decision_brief', content: 'draft', createdAt: at, engine: 'llm', references: ['dc-decision-first'] },
  });
  const rev1: Allocation = { ...alloc('anchor', 'reject'), requestIds: ['anchor'], revision: 1, decidedAt: '2027-01-01T00:01:00.000Z' };
  const rev2: Allocation = { ...alloc('anchor'), requestIds: ['anchor', 'child'], mergedFrom: ['child'], visibility: 'absorbed', revision: 2, decidedAt: '2027-01-01T00:02:00.000Z' };
  const failed: ResolutionRecord = { id: 'res-failed', requestId: 'anchor', verb: 'allow_once', by: 'a_attn', capability: 'dsh.approval', status: 'failed', attempt: 1, idempotencyKey: 'a:failed', at: '2027-01-01T00:03:00.000Z' };
  const succeeded: ResolutionRecord = { ...failed, id: 'res-ok', status: 'succeeded', settledAt: '2027-01-01T00:04:00.000Z', receipt: { at: '2027-01-01T00:04:00.000Z', source: 'dsh', outcome: 'allowed-once' } };
  const events: LedgerEvent[] = [
    { kind: 'request_received', at: 't0', request: req('anchor') },
    { kind: 'request_received', at: 't0', request: req('child') },
    { kind: 'allocation', at: rev1.decidedAt, allocation: rev1 },
    { kind: 'allocation', at: rev2.decidedAt, allocation: rev2 },
    prepared('anchor', '2027-01-01T00:02:00.000Z'),
    prepared('child', '2027-01-01T00:02:00.000Z'),
    { kind: 'resolution', at: '2027-01-01T00:03:00.000Z', resolution: failed },
    { kind: 'resolution', at: '2027-01-01T00:04:00.000Z', resolution: succeeded },
    { kind: 'acted', at: '2027-01-01T00:05:00.000Z', requestId: 'anchor', form: 'now' },
    { kind: 'archive', at: '2027-01-01T00:06:00.000Z', archiveId: 'a-anchor', triggerRequestId: 'anchor', requestIds: ['anchor'], scope: 'request', actor: 'user', reason: 'manual_archive' },
  ];
  const stats = dozingCatUsageStats(events, ['dc-decision-first']);
  const card = stats.cards['dc-decision-first'];
  assert.equal(card.references, 2);
  assert.equal(card.requests, 2, 'both referenced request ids remain visible');
  assert.equal(card.outcomeRequests, 1, 'merged child and anchor share one outcome unit');
  assert.equal(card.states.delivered, 1);
  assert.equal(card.dispositions.accept, 1, 'latest allocation revision wins');
  assert.equal(card.dispositions.reject, 0);
  assert.equal(card.actedRequests, 1);
  assert.equal(card.archivedRequests, 1);
  assert.equal(card.resolutions.succeeded, 1, 'latest resolution wins');
  assert.equal(card.resolutions.failed, 0);
  assert.equal(card.receipts['allowed-once'], 1);
  assert.equal(card.receipts.none, 0);
  assert.equal(stats.references.length, 2);
  for (const row of stats.references) {
    assert.equal(row.anchorId, 'anchor');
    assert.equal(row.requestKnown, true);
    assert.equal(row.state, 'delivered');
    assert.equal(row.acted, true);
    assert.equal(row.archived, true);
    assert.equal(row.disposition, 'accept');
    assert.equal(row.resolutionStatus, 'succeeded');
    assert.equal(row.receiptOutcome, 'allowed-once');
  }
});
