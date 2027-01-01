import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import type { AttentionRequest, ResolutionRecord } from '../core/types.js';
import { previewArchive } from './archive.js';
import { reconcileOrphanSourceDecisions, orphanSourceDecisionCapability } from './orphan-source-decisions.js';

const NOW = Date.parse('2027-01-02T00:00:00.000Z');

function withLedger(run: (ledger: Ledger, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-orphan-decisions-'));
  try { run(new Ledger(join(dir, 'ledger.jsonl')), dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

function request(id: string, source: 'dsh' | 'claude' | 'codex', sourceRef: Record<string, unknown>): AttentionRequest {
  return { id, source, summary: id, class: 'decide', priority: 2, kind: 'decision', provenance: 'agent_request', receivedAt: new Date(NOW - 60_000).toISOString(), sourceRef };
}

const dshApproval = () => request('dsh:approval:a1', 'dsh', { approvalRequestId: 'a1', sessionId: 's1' });
const dshQuestion = () => request('dsh:question:q1', 'dsh', { questionRequestId: 'q1', sessionId: 's1' });
const claudePermission = () => request('claude-hook:sid:PermissionRequest:hash:uuid', 'claude', { hookEventName: 'PermissionRequest', sessionId: 'sid', toolName: 'bash' });
const claudeQuestion = () => request('claude-question:sid:toolu_1', 'claude', { hookEventName: 'PreToolUse', toolName: 'AskUserQuestion', sessionId: 'sid', toolUseId: 'toolu_1' });

function seedRequest(ledger: Ledger, r: AttentionRequest): void {
  ledger.append({ kind: 'request_received', at: r.receivedAt!, request: r });
}

function resolutionsFor(ledger: Ledger, requestId: string): ResolutionRecord[] {
  return ledger.all().filter((e): e is Extract<typeof e, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === requestId).map(e => e.resolution);
}

function latestResolution(ledger: Ledger, requestId: string): ResolutionRecord | undefined {
  const all = resolutionsFor(ledger, requestId);
  return all[all.length - 1];
}

test('orphan pending DSH approval/question and Claude permission/question return to the native source flow and unblock archive', () => {
  withLedger((ledger) => {
    const pending = [dshApproval(), dshQuestion(), claudePermission(), claudeQuestion()];
    for (const r of pending) seedRequest(ledger, r);
    const untouched = request('dsh:turn_end:s1:t1', 'dsh', { sessionId: 's1' });
    seedRequest(ledger, untouched);
    // Codex approvals have their own restart recovery and must not be touched by this module.
    const codex = request('codex:approval:abc', 'codex', { approvalRequestId: 'abc', threadId: 'th1', sessionId: 'th1' });
    seedRequest(ledger, codex);
    // Before reconciliation every pending source decision blocks archive.
    for (const r of pending) {
      const before = previewArchive({ ledger, requestId: r.id });
      assert.ok(before.ok);
      assert.ok(before.blockers.length >= 1, r.id + ' blocks archive before recovery');
      assert.ok(before.blockers.every(b => b.kind === 'pending_approval'), r.id);
    }
    const eventsBefore = ledger.all();
    assert.equal(reconcileOrphanSourceDecisions(ledger, NOW), 4);
    for (const r of pending) {
      const all = resolutionsFor(ledger, r.id);
      assert.equal(all.length, 1, r.id + ' gets one terminal revision');
      const rec = all[0];
      assert.equal(rec.capability, orphanSourceDecisionCapability(r));
      assert.equal(rec.status, 'returned_to_source');
      assert.equal(rec.verb, undefined, 'no invented user decision');
      assert.equal(rec.by, undefined);
      assert.equal(rec.receipt, undefined, 'no invented source receipt/ack');
      assert.equal(rec.idempotencyKey, r.id + ':returned_to_source:1');
      assert.match(rec.error ?? '', /daemon restarted/);
      assert.equal(rec.settledAt, new Date(NOW).toISOString());
      const after = previewArchive({ ledger, requestId: r.id });
      assert.ok(after.ok);
      assert.deepEqual(after.blockers, [], r.id + ' no longer blocks archive');
    }
    assert.equal(resolutionsFor(ledger, untouched.id).length, 0, 'ordinary DSH turn_end request is untouched');
    assert.equal(resolutionsFor(ledger, codex.id).length, 0, 'Codex approval recovery is owned by the Codex bridge');
    const eventsAfter = ledger.all();
    assert.deepEqual(eventsAfter.slice(0, eventsBefore.length), eventsBefore, 'append-only: existing events are never rewritten');
    assert.equal(reconcileOrphanSourceDecisions(ledger, NOW + 1), 0, 'second reconciliation is idempotent');
    assert.equal(ledger.all().length, eventsAfter.length, 'idempotent pass appends nothing');
  });
});

test('submitted Claude permission/question decisions from a previous process become terminal-unconfirmed, never succeeded', () => {
  withLedger((ledger) => {
    for (const r of [claudePermission(), claudeQuestion()]) {
      seedRequest(ledger, r);
      const cap = orphanSourceDecisionCapability(r)!;
      ledger.append({ kind: 'resolution', at: new Date(NOW - 5_000).toISOString(), resolution: {
        id: 'res-' + cap, requestId: r.id, verb: cap === 'claude.question' ? 'answer' : 'allow_once', by: 'user', capability: cap, status: 'submitted',
        attempt: 1, idempotencyKey: r.id + ':' + (cap === 'claude.question' ? 'answer' : 'allow_once') + ':1', at: new Date(NOW - 5_000).toISOString(),
        ...(cap === 'claude.permission' ? { receipt: { at: new Date(NOW - 5_000).toISOString(), source: 'claude', outcome: 'allowed-once' } } : {}),
      } });
      const before = previewArchive({ ledger, requestId: r.id });
      assert.ok(before.ok);
      assert.ok(before.blockers.length >= 1);
      assert.ok(before.blockers.every(b => b.kind === 'awaiting_source_ack'));
    }
    assert.equal(reconcileOrphanSourceDecisions(ledger, NOW), 2);
    for (const r of [claudePermission(), claudeQuestion()]) {
      const all = resolutionsFor(ledger, r.id);
      assert.equal(all.length, 2);
      const latest = all[all.length - 1];
      assert.equal(latest.status, 'timeout');
      assert.equal(latest.unconfirmedAfterRestart, true);
      assert.equal(latest.verb, orphanSourceDecisionCapability(r) === 'claude.question' ? 'answer' : 'allow_once', 'records the user decision without claiming success');
      assert.equal(latest.by, 'user');
      assert.equal(all.some(rec => rec.status === 'succeeded'), false, 'restart never fabricates success');
      assert.equal(latest.error?.includes('unconfirmed'), true);
      const after = previewArchive({ ledger, requestId: r.id });
      assert.ok(after.ok);
      assert.deepEqual(after.blockers, [], 'terminal-unconfirmed restart marker unblocks archive');
    }
    assert.equal(reconcileOrphanSourceDecisions(ledger, NOW + 1000), 0, 'already-marked records are not rewritten');
  });
});

test('DSH submitted stays untouched inside the 30s durable-ack window, then becomes terminal-unconfirmed after it', () => {
  withLedger((ledger) => {
    const fresh = request('dsh:approval:fresh', 'dsh', { approvalRequestId: 'fresh', sessionId: 's1' });
    const stale = dshQuestion();
    seedRequest(ledger, fresh);
    seedRequest(ledger, stale);
    const submittedAt = new Date(NOW - 10_000).toISOString();
    ledger.append({ kind: 'resolution', at: submittedAt, resolution: { id: 'res-fresh', requestId: fresh.id, verb: 'allow_once', by: 'user', capability: 'dsh.approval', status: 'submitted', attempt: 1, idempotencyKey: fresh.id + ':allow_once:1', at: submittedAt, receipt: { at: submittedAt, source: 'dsh', outcome: 'allowed-once' } } });
    const staleAt = new Date(NOW - 40_000).toISOString();
    ledger.append({ kind: 'resolution', at: staleAt, resolution: { id: 'res-stale', requestId: stale.id, verb: 'answer', by: 'user', capability: 'dsh.question', status: 'submitted', attempt: 1, idempotencyKey: stale.id + ':answer:1', at: staleAt, receipt: { at: staleAt, source: 'dsh', outcome: 'answered' } } });
    assert.equal(reconcileOrphanSourceDecisions(ledger, NOW), 1, 'only the stale DSH decision is terminalized');
    assert.deepEqual(resolutionsFor(ledger, fresh.id).map(r => r.status), ['submitted'], 'fresh submitted stays for durable source ack');
    assert.deepEqual(resolutionsFor(ledger, stale.id).map(r => r.status), ['submitted', 'timeout']);
    assert.equal(latestResolution(ledger, stale.id)?.unconfirmedAfterRestart, true);
    assert.equal(latestResolution(ledger, fresh.id)?.unconfirmedAfterRestart, undefined);
    // The fresh one can still be settled by a real source ack (simulated here by the durable shape).
    const acked: ResolutionRecord = { ...resolutionsFor(ledger, fresh.id)[0], status: 'succeeded', settledAt: new Date(NOW + 1_000).toISOString() };
    ledger.append({ kind: 'resolution', at: acked.settledAt!, resolution: acked });
    assert.equal(reconcileOrphanSourceDecisions(ledger, NOW + 31_000), 0, 'succeeded and already-marked records are untouched');
    // A second fresh submitted resolution past its window becomes terminal-unconfirmed on the next reconciliation.
    const next = request('dsh:approval:next', 'dsh', { approvalRequestId: 'next', sessionId: 's1' });
    seedRequest(ledger, next);
    ledger.append({ kind: 'resolution', at: new Date(NOW).toISOString(), resolution: { id: 'res-next', requestId: next.id, verb: 'reject', by: 'user', capability: 'dsh.approval', status: 'submitted', attempt: 1, idempotencyKey: next.id + ':reject:1', at: new Date(NOW).toISOString(), receipt: { at: new Date(NOW).toISOString(), source: 'dsh', outcome: 'rejected' } } });
    assert.equal(reconcileOrphanSourceDecisions(ledger, NOW + 10_000), 0);
    assert.equal(reconcileOrphanSourceDecisions(ledger, NOW + 31_000), 1);
    assert.equal(latestResolution(ledger, next.id)?.unconfirmedAfterRestart, true);
    assert.deepEqual(previewArchive({ ledger, requestId: next.id }).ok ? (previewArchive({ ledger, requestId: next.id }) as any).blockers : [], []);
  });
});

test('normal ack-timeout semantics stay strict: only the explicit restart marker unblocks a decided request', () => {
  withLedger((ledger) => {
    const r = dshApproval();
    seedRequest(ledger, r);
    const at = new Date(NOW - 30_000).toISOString();
    ledger.append({ kind: 'resolution', at, resolution: { id: 'res-plain-timeout', requestId: r.id, verb: 'allow_once', by: 'user', capability: 'dsh.approval', status: 'timeout', attempt: 1, idempotencyKey: r.id + ':allow_once:1', at, settledAt: at, receipt: { at, source: 'dsh', outcome: 'allowed-once' }, error: 'source acknowledgement timeout' } });
    const p = previewArchive({ ledger, requestId: r.id });
    assert.ok(p.ok);
    assert.deepEqual(p.blockers.map(b => b.kind), ['awaiting_source_ack'], 'plain timeout without the restart marker still blocks');
    assert.equal(reconcileOrphanSourceDecisions(ledger, NOW), 0, 'terminal non-submitted resolutions are never rewritten');
  });
});
