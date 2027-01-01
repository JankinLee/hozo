import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DshApprovalBroker } from '../approval-bridge.js';
import { Ledger } from '../../infrastructure/ledger.js';
import { previewArchive } from '../../application/archive.js';
import { sweepSubmittedResolutions } from '../../application/resolution-receipts.js';
import { isCodexTerminalResolution } from '../../core/codex-approval-outcomes.js';
import type { AttentionRequest, LedgerEvent, ResolutionRecord } from '../../core/types.js';
import {
  CODEX_COMMAND_APPROVAL_METHOD,
  CODEX_FILE_CHANGE_APPROVAL_METHOD,
  CodexAppServerError,
  normalizeCodexApprovalRequest,
  normalizeCodexServerNotification,
  type CodexApprovalRequestEvent,
  type CodexJsonRpcId,
  type CodexNormalizedEvent,
  type CodexSafeApprovalDecision,
} from './codex-app-server.js';
import {
  CODEX_APPROVAL_CAPABILITY,
  CODEX_APPROVAL_OUTCOMES,
  CodexApprovalBridge,
  codexApprovalRequestId,
  type CodexApprovalBridgeOptions,
  type CodexApprovalDetachReason,
} from './codex-approval.js';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function waitFor<T>(fn: () => T | undefined | false | null, what: string, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + what);
    await delay(2);
  }
}

function approvalRaw(overrides: Record<string, unknown> = {}) {
  return {
    threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', startedAtMs: 1000,
    command: 'echo bridge', cwd: 'F:/work', reason: 'bridge test',
    approvalId: 'appr-1', kind: 'command', availableDecisions: ['accept', 'decline', 'cancel'],
    ...overrides,
  };
}
function approvalEvent(rpcId: CodexJsonRpcId = 101, raw: Record<string, unknown> = {}): CodexApprovalRequestEvent {
  const event = normalizeCodexApprovalRequest(CODEX_COMMAND_APPROVAL_METHOD, approvalRaw(raw), rpcId);
  assert.ok(event);
  return event!;
}
function resolvedEvent(threadId: string, requestId: CodexJsonRpcId): CodexNormalizedEvent {
  const event = normalizeCodexServerNotification('serverRequest/resolved', { threadId, requestId });
  assert.ok(event);
  return event!;
}
function itemCompletedEvent(threadId: string, turnId: string, itemId: string, status?: string): CodexNormalizedEvent {
  const event = normalizeCodexServerNotification('item/completed', { threadId, turnId, item: { id: itemId, type: 'commandExecution', ...(status !== undefined ? { status } : {}) } });
  assert.ok(event);
  return event!;
}
function turnCompletedEvent(threadId: string, turnId: string, status = 'completed'): CodexNormalizedEvent {
  const event = normalizeCodexServerNotification('turn/completed', { threadId, turn: { id: turnId, status } });
  assert.ok(event);
  return event!;
}

interface Rig {
  dir: string;
  ledgerPath: string;
  broker: DshApprovalBroker;
  state: {
    enabled: boolean; ready: boolean; excluded: boolean;
    ingestCalls: number; ingestImpl: (request: AttentionRequest, options: { shouldAbandon: () => boolean }) => Promise<{ kind: string }>;
    respondCalls: Array<{ event: CodexApprovalRequestEvent; decision: CodexSafeApprovalDecision }>;
    respondImpl?: () => Promise<void>;
    now: number; ttl: number;
    detach: CodexApprovalDetachReason[];
  };
  bridge: CodexApprovalBridge;
  resolutions(requestId: string): ResolutionRecord[];
  cleanup(): void;
}

function makeRig(overrides: Partial<CodexApprovalBridgeOptions> = {}): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-bridge-'));
  const ledgerPath = join(dir, 'ledger.jsonl');
  const broker = new DshApprovalBroker();
  const state: Rig['state'] = {
    enabled: true, ready: true, excluded: false,
    ingestCalls: 0,
    ingestImpl: async () => ({ kind: 'ingested' }),
    respondCalls: [],
    now: 1_000_000, ttl: 60_000, detach: [],
  };
  const bridge = new CodexApprovalBridge({
    broker,
    ledgerPath,
    isEnabled: () => state.enabled,
    isReady: () => state.ready,
    isExcluded: () => state.excluded,
    ingest: async (request, options) => { state.ingestCalls += 1; return state.ingestImpl(request, options); },
    respond: async (event, decision) => {
      state.respondCalls.push({ event, decision });
      if (state.respondImpl) await state.respondImpl();
    },
    nowMs: () => state.now,
    outcomeTtlMs: state.ttl,
    ...overrides,
  });
  return {
    dir, ledgerPath, broker, state, bridge,
    resolutions(requestId: string) {
      return (new Ledger(ledgerPath).all() as LedgerEvent[])
        .filter((event): event is Extract<LedgerEvent, { kind: 'resolution' }> => event.kind === 'resolution')
        .map((event) => event.resolution)
        .filter((resolution) => resolution.requestId === requestId);
    },
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}

test('bridge never claims when source disabled, Hozo not ready, excluded or duplicate; claim is a codex.approval pending gate', async () => {
  const rig = makeRig();
  try {
    const event = approvalEvent(11);
    const requestId = codexApprovalRequestId(event);
    rig.state.enabled = false;
    rig.bridge.handleEvent(event);
    await delay(5);
    assert.equal(rig.broker.has(requestId), false);
    rig.state.enabled = true; rig.state.ready = false;
    rig.bridge.handleEvent(event);
    await delay(5);
    assert.equal(rig.broker.has(requestId), false);
    rig.state.ready = true; rig.state.excluded = true;
    rig.bridge.handleEvent(event);
    await delay(5);
    assert.equal(rig.broker.has(requestId), false);
    assert.equal(rig.state.ingestCalls, 0, 'guards run before ingest');
    assert.equal(rig.state.respondCalls.length, 0);
    rig.state.excluded = false;
    rig.bridge.handleEvent(event);
    await waitFor(() => rig.broker.has(requestId), 'pending broker lease');
    const view = rig.broker.view(requestId);
    assert.equal(view?.capability, CODEX_APPROVAL_CAPABILITY);
    assert.deepEqual((view as any).options.map((o: any) => o.verb), ['allow_once', 'reject']);
    // A duplicate delivery (even on another connection id with the same business key) is idempotent.
    rig.bridge.handleEvent(approvalEvent(12));
    await delay(10);
    assert.equal(rig.state.ingestCalls, 1);
    assert.equal(rig.state.respondCalls.length, 0, 'no automatic response while pending');
    assert.equal(rig.resolutions(requestId).length, 0);
    assert.equal(rig.broker.resolve(requestId, 'reject').ok, true);
    await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'submitted'), 'submitted resolution');
    assert.equal(rig.state.respondCalls.length, 1);
    assert.equal(rig.state.respondCalls[0].decision, 'decline');
    const submitted = rig.resolutions(requestId).find(r => r.status === 'submitted')!;
    assert.equal(submitted.capability, CODEX_APPROVAL_CAPABILITY);
    assert.equal(submitted.verb, 'reject');
    assert.equal(submitted.by, 'user');
    assert.equal(submitted.receipt, undefined, 'submitted carries no success receipt');
    assert.equal(submitted.idempotencyKey, requestId + ':reject:1');
    rig.bridge.handleEvent(approvalEvent(13));
    await delay(10);
    assert.equal(rig.state.ingestCalls, 1, 're-delivery after claim is ignored');
    rig.bridge.handleEvent(itemCompletedEvent('thread-1', 'turn-1', 'item-1', 'declined'));
    await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'succeeded'), 'successful item settlement');
    const settled = rig.resolutions(requestId).at(-1)!;
    assert.equal(settled.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.DECLINED_ITEM_DECLINED);
    assert.equal(rig.state.respondCalls.length, 1);
  } finally { rig.cleanup(); }
});

test('bridge never responds or records success for abandoned/not_managed/held/unavailable ingest outcomes', async () => {
  for (const kind of ['abandoned', 'not_managed', 'held', 'unavailable']) {
    const rig = makeRig();
    try {
      rig.state.ingestImpl = async () => ({ kind });
      const event = approvalEvent(21);
      const requestId = codexApprovalRequestId(event);
      rig.bridge.handleEvent(event);
      await delay(15);
      assert.equal(rig.broker.has(requestId), false, kind + ': no pending card');
      assert.equal(rig.state.respondCalls.length, 0, kind + ': no source response');
      assert.equal(rig.resolutions(requestId).length, 0, kind + ': no resolution fabricated');
      rig.bridge.handleEvent(event);
      await delay(5);
      assert.equal(rig.state.ingestCalls, 1, kind + ': a repeat after release is not re-claimed');
    } finally { rig.cleanup(); }
  }
});

test('serverRequest/resolved before a Hozo decision clears the card and records an honest non-success, never accept/decline', async () => {
  const rig = makeRig();
  try {
    const event = approvalEvent(31);
    const requestId = codexApprovalRequestId(event);
    rig.bridge.handleEvent(event);
    await waitFor(() => rig.broker.has(requestId), 'pending');
    rig.bridge.handleEvent(resolvedEvent('thread-1', 31));
    await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'returned_to_source'), 'returned_to_source resolution');
    const record = rig.resolutions(requestId).at(-1)!;
    assert.equal(record.verb, undefined);
    assert.equal(record.by, undefined);
    assert.equal(record.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.REQUEST_CLEARED);
    assert.match(record.error ?? '', /another client may have answered first/);
    assert.equal(rig.state.respondCalls.length, 0);
    assert.equal(rig.resolutions(requestId).some(r => r.status === 'succeeded' || r.status === 'submitted' || r.status === 'timeout'), false);
    assert.equal(rig.broker.has(requestId), false);
  } finally { rig.cleanup(); }
});

test('resolved correlation distinguishes numeric and string JSON-RPC ids and threads', async () => {
  const rig = makeRig();
  try {
    const numeric = approvalEvent(41, { approvalId: 'appr-num' });
    const text = approvalEvent('41', { approvalId: 'appr-str' });
    const otherThread = approvalEvent(42, { approvalId: 'appr-other', threadId: 'thread-2' });
    const idNumeric = codexApprovalRequestId(numeric);
    const idText = codexApprovalRequestId(text);
    const idOther = codexApprovalRequestId(otherThread);
    rig.bridge.handleEvent(numeric); rig.bridge.handleEvent(text); rig.bridge.handleEvent(otherThread);
    await waitFor(() => rig.broker.has(idNumeric) && rig.broker.has(idText) && rig.broker.has(idOther), 'three pending');
    rig.bridge.handleEvent(resolvedEvent('thread-1', '41'));
    await waitFor(() => rig.resolutions(idText).length === 1, 'only the string id request is cleared');
    assert.equal(rig.broker.has(idNumeric), true, 'numeric id 41 is not the same pending request as string 41');
    assert.equal(rig.resolutions(idNumeric).length, 0);
    assert.equal(rig.broker.has(idOther), true, 'other thread is untouched');
    rig.bridge.handleEvent(resolvedEvent('thread-1', 41));
    await waitFor(() => rig.resolutions(idNumeric).length === 1, 'numeric id resolved');
    assert.equal(rig.broker.has(idOther), true);
    rig.bridge.handleEvent(resolvedEvent('thread-2', 42));
    await waitFor(() => rig.resolutions(idOther).length === 1, 'other thread resolved');
    assert.equal(rig.state.respondCalls.length, 0);
  } finally { rig.cleanup(); }
});

test('resolved after Hozo submitted never settles early; item/completed completed settles approved-item-completed', async () => {
  const rig = makeRig();
  try {
    const event = approvalEvent(51);
    const requestId = codexApprovalRequestId(event);
    rig.bridge.handleEvent(event);
    await waitFor(() => rig.broker.has(requestId), 'pending');
    rig.state.respondImpl = async () => {};
    assert.equal(rig.broker.resolve(requestId, 'allow_once').ok, true);
    await waitFor(() => rig.state.respondCalls.length === 1, 'accept written');
    assert.equal(rig.state.respondCalls[0].decision, 'accept');
    await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'submitted'), 'submitted');
    rig.bridge.handleEvent(resolvedEvent('thread-1', 51));
    await delay(10);
    assert.equal(rig.resolutions(requestId).at(-1)?.status, 'submitted', 'resolved alone is not a success receipt');
    assert.equal(rig.bridge.activeResolutionIds().length, 1);
    rig.bridge.handleEvent(itemCompletedEvent('thread-1', 'turn-1', 'item-1', 'completed'));
    await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'succeeded'), 'succeeded via item/completed');
    const settled = rig.resolutions(requestId).at(-1)!;
    assert.equal(settled.receipt?.source, 'codex');
    assert.equal(settled.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.APPROVED_ITEM_COMPLETED);
    assert.match(settled.receipt?.detail ?? '', /does not prove task completion or delivery/);
    assert.equal(settled.verb, 'allow_once');
    assert.equal(rig.bridge.activeResolutionIds().length, 0);
    rig.bridge.handleEvent(itemCompletedEvent('thread-1', 'turn-1', 'item-1', 'declined'));
    await delay(10);
    assert.equal(rig.resolutions(requestId).at(-1)?.status, 'succeeded', 'a second item event never rewrites a settled record');
  } finally { rig.cleanup(); }
});

test('contradicting item status after accept/decline is recorded as failed, not Hozo success', async () => {
  for (const [verb, status, expectedOutcome] of [
    ['allow_once', 'declined', CODEX_APPROVAL_OUTCOMES.ITEM_DECLINED_AFTER_ACCEPT],
    ['reject', 'completed', CODEX_APPROVAL_OUTCOMES.ITEM_COMPLETED_AFTER_DECLINE],
    ['allow_once', 'failed', CODEX_APPROVAL_OUTCOMES.ITEM_FAILED],
    ['reject', 'weird-status', CODEX_APPROVAL_OUTCOMES.ITEM_STATUS_OTHER],
  ] as const) {
    const rig = makeRig();
    try {
      const event = approvalEvent(61, { approvalId: 'appr-' + verb + '-' + status });
      const requestId = codexApprovalRequestId(event);
      rig.bridge.handleEvent(event);
      await waitFor(() => rig.broker.has(requestId), 'pending');
      assert.equal(rig.broker.resolve(requestId, verb).ok, true);
      await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'submitted'), 'submitted');
      rig.bridge.handleEvent(itemCompletedEvent('thread-1', 'turn-1', 'item-1', status));
      await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'failed'), 'failed settlement');
      const final = rig.resolutions(requestId).at(-1)!;
      assert.equal(final.status, 'failed');
      assert.equal(final.receipt?.outcome, expectedOutcome);
      assert.equal(rig.resolutions(requestId).some(r => r.status === 'succeeded'), false);
      assert.equal(final.verb, verb);
      assert.match(final.error ?? '', /Codex item|unrecognized/);
    } finally { rig.cleanup(); }
  }
});

test('item/completed before a decision clears the pending card without a response; respond NOT_PENDING is not submitted', async () => {
  const rig = makeRig();
  try {
    const early = approvalEvent(71, { approvalId: 'early' });
    const earlyId = codexApprovalRequestId(early);
    rig.bridge.handleEvent(early);
    await waitFor(() => rig.broker.has(earlyId), 'pending');
    rig.bridge.handleEvent(itemCompletedEvent('thread-1', 'turn-1', 'item-1', 'declined'));
    await waitFor(() => rig.resolutions(earlyId).length === 1, 'item-before-decision resolution');
    const record = rig.resolutions(earlyId)[0];
    assert.equal(record.status, 'returned_to_source');
    assert.equal(record.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.REQUEST_CLEARED);
    assert.equal(record.verb, undefined);
    assert.equal(rig.state.respondCalls.length, 0);
    assert.equal(rig.broker.has(earlyId), false);

    const raced = approvalEvent(72, { approvalId: 'raced' });
    const racedId = codexApprovalRequestId(raced);
    rig.state.respondImpl = async () => { throw new CodexAppServerError('SERVER_REQUEST_NOT_PENDING', 'already answered'); };
    rig.bridge.handleEvent(raced);
    await waitFor(() => rig.broker.has(racedId), 'raced pending');
    assert.equal(rig.broker.resolve(racedId, 'allow_once').ok, true);
    await waitFor(() => rig.resolutions(racedId).some(r => r.status === 'returned_to_source'), 'non-submission record');
    assert.equal(rig.resolutions(racedId).some(r => r.status === 'submitted' || r.status === 'succeeded'), false, 'NOT_PENDING never writes submitted/success');
    assert.equal(rig.resolutions(racedId).at(-1)?.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.DECISION_NOT_SUBMITTED);
    assert.equal(rig.resolutions(racedId).at(-1)?.verb, undefined);
  } finally { rig.cleanup(); }
});

test('turn.completed without item.completed is unconfirmed; explicit outcome TTL expires non-success and late item cannot upgrade', async () => {
  const rig = makeRig({ outcomeTtlMs: 1_000 });
  try {
    const turnEnded = approvalEvent(81, { approvalId: 'turn-ended' });
    const turnEndedId = codexApprovalRequestId(turnEnded);
    rig.state.respondImpl = async () => {};
    rig.bridge.handleEvent(turnEnded);
    await waitFor(() => rig.broker.has(turnEndedId), 'pending');
    assert.equal(rig.broker.resolve(turnEndedId, 'allow_once').ok, true);
    await waitFor(() => rig.resolutions(turnEndedId).some(r => r.status === 'submitted'), 'submitted');
    rig.bridge.handleEvent(turnCompletedEvent('thread-1', 'turn-1', 'interrupted'));
    await waitFor(() => rig.resolutions(turnEndedId).some(r => r.status === 'timeout'), 'timeout from turn end');
    const ended = rig.resolutions(turnEndedId).at(-1)!;
    assert.equal(ended.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.OUTCOME_UNCONFIRMED);
    assert.match(ended.receipt?.detail ?? '', /turn\/completed status=interrupted/);
    assert.equal(rig.resolutions(turnEndedId).some(r => r.status === 'succeeded'), false);

    const ttlEvent = approvalEvent(82, { approvalId: 'ttl' });
    const ttlId = codexApprovalRequestId(ttlEvent);
    rig.bridge.handleEvent(ttlEvent);
    await waitFor(() => rig.broker.has(ttlId), 'ttl pending');
    assert.equal(rig.broker.resolve(ttlId, 'reject').ok, true);
    await waitFor(() => rig.resolutions(ttlId).some(r => r.status === 'submitted'), 'ttl submitted');
    assert.equal(rig.bridge.activeResolutionIds().length, 1);
    rig.state.now += 1_500;
    assert.equal(rig.bridge.pruneExpired(rig.state.now), 1);
    const expired = rig.resolutions(ttlId).at(-1)!;
    assert.equal(expired.status, 'timeout');
    assert.equal(expired.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.OUTCOME_UNCONFIRMED);
    assert.equal(expired.verb, 'reject');
    rig.bridge.handleEvent(itemCompletedEvent('thread-1', 'turn-1', 'item-1', 'declined'));
    await delay(10);
    assert.equal(rig.resolutions(ttlId).at(-1)?.status, 'timeout', 'late item/completed after TTL never upgrades');
  } finally { rig.cleanup(); }
});

test('detach cancels undecided leases without response and settles submitted-waiting as unconfirmed', async () => {
  for (const reason of ['connection-lost', 'source-disabled', 'daemon-close'] as const) {
    const rig = makeRig();
    try {
      rig.state.respondImpl = async () => {};
      const pending = approvalEvent(91, { approvalId: 'pending-' + reason });
      const pendingId = codexApprovalRequestId(pending);
      rig.bridge.handleEvent(pending);
      await waitFor(() => rig.broker.has(pendingId), 'pending');
      rig.bridge.detach(reason);
      await waitFor(() => rig.resolutions(pendingId).some(r => r.status === 'returned_to_source'), 'pending detached resolution');
      assert.equal(rig.resolutions(pendingId).at(-1)?.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.CONNECTION_LOST);
      assert.equal(rig.resolutions(pendingId).at(-1)?.verb, undefined);
      assert.equal(rig.state.respondCalls.length, 0, reason + ': never auto-sends a decision');
      assert.equal(rig.broker.has(pendingId), false);
      const submitted = approvalEvent(92, { approvalId: 'submitted-' + reason });
      const submittedId = codexApprovalRequestId(submitted);
      rig.state.now += 10;
      rig.bridge.handleEvent(submitted);
      await waitFor(() => rig.broker.has(submittedId), 'submitted pending');
      assert.equal(rig.broker.resolve(submittedId, 'allow_once').ok, true);
      await waitFor(() => rig.resolutions(submittedId).some(r => r.status === 'submitted'), 'submitted');
      rig.bridge.detach(reason);
      await waitFor(() => rig.resolutions(submittedId).some(r => r.status === 'timeout'), 'detached submitted settles');
      const final = rig.resolutions(submittedId).at(-1)!;
      assert.equal(final.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.OUTCOME_UNCONFIRMED);
      assert.notEqual(final.status, 'succeeded');
      assert.equal(rig.state.respondCalls.length, 1, 'only the explicit user decision was written');
      rig.bridge.handleEvent(itemCompletedEvent('thread-1', 'turn-1', 'item-1', 'completed'));
      await delay(5);
      assert.equal(rig.resolutions(submittedId).at(-1)?.status, 'timeout');
    } finally { rig.cleanup(); }
  }
});

test('archive blockers: pending/submitted block; terminal Codex outcomes (success, conflict, cleared, unconfirmed) are archiveable', () => {
  const rig = makeRig();
  try {
    const event = approvalEvent(111);
    const requestId = codexApprovalRequestId(event);
    const request: AttentionRequest = {
      id: requestId, source: 'codex', summary: 'Codex 请求批准执行命令：echo', class: 'decide', priority: 2, kind: 'decision',
      noMerge: true, sourceRef: { approvalRequestId: event.businessId },
    };
    const ledger = new Ledger(rig.ledgerPath);
    ledger.append({ kind: 'request_received', at: 't0', request });
    const preview = () => previewArchive({ ledger, requestId });
    let result = preview();
    assert.equal(result.ok, true);
    assert.deepEqual((result as any).blockers.map((b: any) => b.kind), ['pending_approval']);
    const base = { id: 'res-codex-archive', requestId, capability: CODEX_APPROVAL_CAPABILITY, attempt: 1, idempotencyKey: requestId + ':allow_once:1', at: '2027-01-01T00:00:00.000Z', verb: 'allow_once', by: 'user' as const };
    ledger.append({ kind: 'resolution', at: 't1', resolution: { ...base, status: 'submitted' } });
    result = preview();
    assert.deepEqual((result as any).blockers.map((b: any) => b.kind), ['awaiting_source_ack']);
    ledger.append({ kind: 'resolution', at: 't2', resolution: { ...base, status: 'failed', settledAt: 't2', receipt: { at: 't2', source: 'codex', outcome: CODEX_APPROVAL_OUTCOMES.ITEM_DECLINED_AFTER_ACCEPT, detail: 'conflict' }, error: 'conflict' } });
    result = preview();
    assert.deepEqual((result as any).blockers, [], 'a terminal conflicting item outcome does not block archive forever');
    ledger.append({ kind: 'resolution', at: 't3', resolution: { id: 'res-returned', requestId, capability: CODEX_APPROVAL_CAPABILITY, attempt: 1, idempotencyKey: requestId + ':returned_to_source:1', at: 't3', settledAt: 't3', status: 'returned_to_source', receipt: { at: 't3', source: 'codex', outcome: CODEX_APPROVAL_OUTCOMES.REQUEST_CLEARED, detail: 'cleared' }, error: 'cleared' } });
    result = preview();
    assert.deepEqual((result as any).blockers, []);
    ledger.append({ kind: 'resolution', at: 't4', resolution: { ...base, status: 'succeeded', settledAt: 't4', receipt: { at: 't4', source: 'codex', outcome: CODEX_APPROVAL_OUTCOMES.APPROVED_ITEM_COMPLETED, detail: 'completed' } } });
    result = preview();
    assert.deepEqual((result as any).blockers, []);
    ledger.append({ kind: 'resolution', at: 't5', resolution: { ...base, status: 'failed', settledAt: 't5', error: 'ingest failed before Codex decision delivery' } });
    result = preview();
    assert.deepEqual((result as any).blockers.map((b: any) => b.kind), ['pending_approval'], 'a generic failed attempt without a terminal Codex item outcome still blocks');
  } finally { rig.cleanup(); }
});

test('fileChange approvals use the same capability and never auto-answer during claim', async () => {
  const rig = makeRig();
  try {
    const event = normalizeCodexApprovalRequest(CODEX_FILE_CHANGE_APPROVAL_METHOD, { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-f', startedAtMs: 1000, reason: 'edit' }, 131);
    assert.ok(event);
    const requestId = codexApprovalRequestId(event!);
    rig.bridge.handleEvent(event!);
    await waitFor(() => rig.broker.has(requestId), 'fileChange pending');
    assert.equal(rig.broker.view(requestId)?.capability, CODEX_APPROVAL_CAPABILITY);
    assert.equal(rig.state.respondCalls.length, 0);
    assert.equal(rig.broker.resolve(requestId, 'allow_once').ok, true);
    await waitFor(() => rig.state.respondCalls.length === 1, 'fileChange accept write');
    assert.equal(rig.state.respondCalls[0].decision, 'accept');
    await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'submitted'), 'submitted');
    rig.bridge.handleEvent(itemCompletedEvent('thread-1', 'turn-1', 'item-f', 'completed'));
    await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'succeeded'), 'succeeded');
    assert.equal(rig.resolutions(requestId).at(-1)?.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.APPROVED_ITEM_COMPLETED);
  } finally { rig.cleanup(); }
});

test('generic sweep timeout of a stale submitted codex.approval carries a terminal codex-outcome-unconfirmed receipt and unblocks archive', () => {
  const rig = makeRig();
  try {
    const event = approvalEvent(141);
    const requestId = codexApprovalRequestId(event);
    const request: AttentionRequest = {
      id: requestId, source: 'codex', summary: 'Codex 请求批准执行命令：echo sweep', class: 'decide', priority: 2, kind: 'decision',
      noMerge: true, sourceRef: { approvalRequestId: event.businessId },
    };
    const ledger = new Ledger(rig.ledgerPath);
    ledger.append({ kind: 'request_received', at: '2027-01-01T00:00:00.000Z', request });
    const oldAt = new Date(rig.state.now - 31_000).toISOString();
    const submitted = {
      id: 'res-sweep-codex', requestId, verb: 'allow_once', by: 'user' as const, capability: CODEX_APPROVAL_CAPABILITY,
      status: 'submitted' as const, attempt: 1, idempotencyKey: requestId + ':allow_once:1', at: oldAt,
    };
    ledger.append({ kind: 'resolution', at: oldAt, resolution: submitted });
    let result = previewArchive({ ledger, requestId });
    assert.deepEqual((result as any).blockers.map((b: any) => b.kind), ['awaiting_source_ack']);
    assert.equal(sweepSubmittedResolutions(ledger, rig.state.now), 1);
    const latest = rig.resolutions(requestId).at(-1)!;
    assert.equal(latest.status, 'timeout');
    assert.equal(latest.receipt?.source, 'codex');
    assert.equal(latest.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.OUTCOME_UNCONFIRMED);
    assert.match(latest.receipt?.detail ?? '', /unconfirmed, not approved or successful/);
    assert.equal(latest.verb, 'allow_once');
    assert.equal(isCodexTerminalResolution(latest), true);
    result = previewArchive({ ledger, requestId });
    assert.deepEqual((result as any).blockers, [], 'terminal codex timeout must no longer block archive after the generic sweep');
    assert.equal(rig.resolutions(requestId).some(r => r.status === 'succeeded'), false);
    assert.equal(sweepSubmittedResolutions(ledger, rig.state.now + 60_000), 0, 'terminal timeout is not swept again');
  } finally { rig.cleanup(); }
});
