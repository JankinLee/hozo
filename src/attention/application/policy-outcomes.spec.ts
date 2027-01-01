import test from 'node:test';
import assert from 'node:assert/strict';
import { policyOutcomeStats } from './policy-outcomes.js';
import type { Allocation, AttentionRequest, LedgerEvent, ResolutionRecord } from '../core/types.js';

function req(id: string): AttentionRequest {
  return { id, source: 'test', summary: id, class: 'decide', priority: 2 };
}

function alloc(id: string, disposition: Allocation['disposition'] = 'accept'): Allocation {
  return { requestIds: [id], disposition, release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'test', decidedAt: '2027-01-01T00:00:00.000Z' };
}

test('policyOutcomeStats joins policy hits to request state, user action, archive, disposition and receipt without claiming causality', () => {
  const resolution: ResolutionRecord = { id: 'res-r5', requestId: 'r5', verb: 'allow_once', by: 'user', capability: 'dsh.approval', status: 'succeeded', attempt: 1, idempotencyKey: 'r5:allow_once:1', at: '2027-01-01T03:00:00.000Z', settledAt: '2027-01-01T03:00:01.000Z', receipt: { at: '2027-01-01T03:00:01.000Z', source: 'dsh', outcome: 'allowed-once' } };
  const events: LedgerEvent[] = [
    { kind: 'request_received', at: 't0', request: req('r1') },
    { kind: 'allocation', at: 't0', allocation: alloc('r1') },
    { kind: 'policy_hit', at: '2027-01-01T00:00:00.000Z', policyId: 'P-ATTN-02', requestId: 'r1' },
    { kind: 'policy_hit', at: '2027-01-01T01:00:00.000Z', policyId: 'P-ATTN-02', requestId: 'r1' },
    { kind: 'policy_hit', at: '2027-01-01T00:00:00.000Z', policyId: 'P-ATTN-04', requestId: 'r1' },
    { kind: 'request_received', at: 't0', request: req('r2') },
    { kind: 'allocation', at: 't0', allocation: alloc('r2') },
    { kind: 'policy_hit', at: '2027-01-01T02:00:00.000Z', policyId: 'P-ATTN-02', requestId: 'r2' },
    { kind: 'ignore', at: 't1', requestId: 'r2' },
    { kind: 'archive', at: 't2', archiveId: 'a1', triggerRequestId: 'r2', requestIds: ['r2'], scope: 'request', actor: 'user', reason: 'manual_archive' },
    { kind: 'request_received', at: 't0', request: req('r3') },
    { kind: 'allocation', at: 't0', allocation: alloc('r3', 'reject') },
    { kind: 'policy_hit', at: '2027-01-01T02:30:00.000Z', policyId: 'P-ATTN-02', requestId: 'r3' },
    { kind: 'acted', at: 't1', requestId: 'r3', form: 'now' },
    { kind: 'request_received', at: 't0', request: req('r5') },
    { kind: 'allocation', at: 't0', allocation: alloc('r5') },
    { kind: 'policy_hit', at: '2027-01-01T03:00:00.000Z', policyId: 'P-ATTN-02', requestId: 'r5' },
    { kind: 'resolution', at: '2027-01-01T03:00:01.000Z', resolution },
    { kind: 'policy_hit', at: '2027-01-01T04:00:00.000Z', policyId: 'P-ATTN-02', requestId: 'r4' },
  ];
  const out = policyOutcomeStats(events);
  assert.equal(out.requests.length, 6, 'one row per policy/request pair; duplicate hits of r1 collapse into one row');
  const p2 = out.policies['P-ATTN-02'];
  assert.equal(p2.hits, 6);
  assert.equal(p2.requests, 5);
  assert.equal(p2.outcomeRequests, 5);
  assert.equal(p2.lastHit, '2027-01-01T04:00:00.000Z');
  assert.deepEqual(p2.states, { open: 1, delivered: 1, deferred: 0, resolved: 1, ignored: 1, unknown: 1 });
  assert.deepEqual(p2.dispositions, { accept: 3, reject: 1, return: 0, absorb: 0, unknown: 1 });
  assert.equal(p2.actedRequests, 1);
  assert.equal(p2.ignoredRequests, 1);
  assert.equal(p2.archivedRequests, 1);
  assert.equal(p2.resolutions.succeeded, 1);
  assert.equal(p2.resolutions.none, 4);
  assert.equal(p2.receipts['allowed-once'], 1);
  assert.equal(p2.receipts.none, 4);
  const p4 = out.policies['P-ATTN-04'];
  assert.equal(p4.hits, 1);
  assert.equal(p4.requests, 1);
  assert.equal(p4.states.open, 1);
  assert.equal(p4.dispositions.accept, 1);
  const row = (policyId: string, requestId: string) => out.requests.find(r => r.policyId === policyId && r.requestId === requestId)!;
  const r1 = row('P-ATTN-02', 'r1');
  assert.equal(r1.hits, 2);
  assert.equal(r1.firstHit, '2027-01-01T00:00:00.000Z');
  assert.equal(r1.lastHit, '2027-01-01T01:00:00.000Z');
  assert.equal(r1.requestKnown, true);
  assert.equal(r1.acted, false);
  assert.equal(r1.disposition, 'accept');
  assert.equal(r1.state, 'open');
  const r2 = row('P-ATTN-02', 'r2');
  assert.equal(r2.state, 'ignored');
  assert.equal(r2.archived, true);
  const r5 = row('P-ATTN-02', 'r5');
  assert.equal(r5.state, 'resolved');
  assert.equal(r5.resolutionStatus, 'succeeded');
  assert.equal(r5.receiptOutcome, 'allowed-once');
  assert.equal(r5.acted, false);
  const r4 = row('P-ATTN-02', 'r4');
  assert.equal(r4.requestKnown, false);
  assert.equal(r4.state, 'unknown');
  assert.equal(r4.disposition, undefined);
  assert.equal(r4.resolutionStatus, undefined);
  const empty = policyOutcomeStats([]);
  assert.deepEqual(empty, { policies: {}, requests: [] });
});

test('policyOutcomeStats resolves merged child hits to anchor outcomes, latest allocation revision and latest resolution', () => {
  const anchorReq = req('anchor');
  const childReq = req('child');
  const rev1: Allocation = { ...alloc('anchor', 'reject'), requestIds: ['anchor'], revision: 1, decidedAt: '2027-01-01T00:01:00.000Z' };
  const rev2: Allocation = { ...alloc('anchor'), requestIds: ['anchor', 'child'], mergedFrom: ['child'], visibility: 'absorbed', revision: 2, decidedAt: '2027-01-01T00:02:00.000Z' };
  const failed: ResolutionRecord = { id: 'res-failed', requestId: 'anchor', verb: 'allow_once', by: 'a_attn', capability: 'dsh.approval', status: 'failed', attempt: 1, idempotencyKey: 'a:failed', at: '2027-01-01T00:03:00.000Z' };
  const succeeded: ResolutionRecord = { ...failed, id: 'res-ok', status: 'succeeded', settledAt: '2027-01-01T00:04:00.000Z', receipt: { at: '2027-01-01T00:04:00.000Z', source: 'dsh', outcome: 'allowed-once' } };
  const events: LedgerEvent[] = [
    { kind: 'request_received', at: 't0', request: anchorReq },
    { kind: 'request_received', at: 't0', request: childReq },
    { kind: 'allocation', at: rev1.decidedAt, allocation: rev1 },
    { kind: 'allocation', at: rev2.decidedAt, allocation: rev2 },
    { kind: 'policy_hit', at: '2027-01-01T00:02:00.000Z', policyId: 'P-ATTN-04', requestId: 'child' },
    { kind: 'policy_hit', at: '2027-01-01T00:02:00.000Z', policyId: 'P-ATTN-04', requestId: 'anchor' },
    { kind: 'resolution', at: '2027-01-01T00:03:00.000Z', resolution: failed },
    { kind: 'resolution', at: '2027-01-01T00:04:00.000Z', resolution: succeeded },
    { kind: 'acted', at: '2027-01-01T00:05:00.000Z', requestId: 'anchor', form: 'now' },
    { kind: 'archive', at: '2027-01-01T00:06:00.000Z', archiveId: 'a-anchor', triggerRequestId: 'anchor', requestIds: ['anchor'], scope: 'request', actor: 'user', reason: 'manual_archive' },
  ];
  const out = policyOutcomeStats(events);
  const p4 = out.policies['P-ATTN-04'];
  assert.equal(p4.hits, 2);
  assert.equal(p4.requests, 2, 'both hit request ids remain visible');
  assert.equal(p4.outcomeRequests, 1, 'merged child and anchor share one outcome unit');
  assert.equal(p4.dispositions.accept, 1, 'latest allocation revision wins');
  assert.equal(p4.dispositions.reject, 0);
  assert.equal(p4.states.delivered, 1, 'the anchor acted after its resolved step');
  assert.equal(p4.states.resolved, 0);
  assert.equal(p4.actedRequests, 1, 'one unit outcome even with two policy-hit requests');
  assert.equal(p4.archivedRequests, 1);
  assert.equal(p4.resolutions.succeeded, 1, 'the latest resolution for the anchor wins');
  assert.equal(p4.resolutions.failed, 0);
  assert.equal(p4.receipts['allowed-once'], 1);
  const rows = out.requests.filter(row => row.policyId === 'P-ATTN-04');
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.anchorId, 'anchor');
    assert.equal(row.disposition, 'accept');
    assert.equal(row.state, 'delivered');
    assert.equal(row.acted, true);
    assert.equal(row.archived, true);
    assert.equal(row.resolutionStatus, 'succeeded');
    assert.equal(row.receiptOutcome, 'allowed-once');
  }
});
