import { attachDistinction } from '../core/distinction.js';
import { allocationCalibrationEvents } from './autonomy-decision.js';
import { terminalStates } from '../core/terminal-state.js';
import { prepareRequest } from './prepare.js';
import { reallocateWithJudge } from './reallocate.js';
import { isBootstrapFrame } from './bootstrap.js';
import { ATTN_UNAVAILABLE_REASON, BOOTSTRAP_FRAME_REASON } from '../core/model-readiness.js';
import type { Ledger } from '../infrastructure/ledger.js';
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot, LedgerEvent, PreparedAction } from '../core/types.js';
import type { EscapeHit } from '../core/escape.js';
import { frameReference } from './frame.js';

export interface RejudgeByIdInput {
  /** Anchor id, or any merged member id (normalized to allocation.requestIds[0]). */
  id: string;
  ledger: Ledger;
  frame: Frame;
  judge: (request: AttentionRequest) => Promise<JudgeSnapshot>;
  /** Optional LLM prepare callback (CLI --llm); failures keep the template prepared draft. */
  prepareLlm?: (request: AttentionRequest, allocation: Allocation) => Promise<PreparedAction>;
  /** Explicit clock for replay/tests. When omitted, the decision time is taken after the judge await. */
  now?: Date;
  /** Live readiness recheck after each model await (CLI passes Frame+model readiness). */
  readyNow?: () => boolean;
  /** Caller-owned deferred memory exposure sinks; committed only with the corresponding event. */
  exposureOut?: { judge?: { memoryIds: string[]; at: string }; prepare?: { memoryIds: string[]; at: string } };
}

export interface RejudgeByIdResult {
  id: string;
  judged: JudgeSnapshot;
  request: AttentionRequest;
  allocation: Allocation;
  escapes: EscapeHit[];
  prepared: PreparedAction;
}

interface AnchorState { allocation: Allocation; request: AttentionRequest; }

function latestAllocationFor(events: LedgerEvent[], anchorId: string): Allocation | undefined {
  let out: Allocation | undefined;
  for (const e of events) if (e.kind === 'allocation' && e.allocation.requestIds.includes(anchorId)) out = e.allocation;
  return out;
}

function latestRequestFor(events: LedgerEvent[], anchorId: string): AttentionRequest | undefined {
  let out: AttentionRequest | undefined;
  for (const e of events) if (e.kind === 'request_received' && e.request.id === anchorId) out = e.request;
  return out;
}

function readAnchorState(events: LedgerEvent[], anchorId: string): AnchorState | undefined {
  const allocation = latestAllocationFor(events, anchorId);
  const request = latestRequestFor(events, anchorId);
  return allocation && request ? { allocation, request } : undefined;
}

function sameAnchorState(a: AnchorState, b: AnchorState): boolean {
  return JSON.stringify(a.allocation) === JSON.stringify(b.allocation) && JSON.stringify(a.request) === JSON.stringify(b.request);
}

/** Decision fields only: revision/decidedAt/cutRef/reason/ids are recalculated bookkeeping. */
function decisionShape(a: Allocation): string {
  const { revision: _revision, decidedAt: _decidedAt, cutRef: _cutRef, reason: _reason, requestIds: _requestIds, mergedFrom: _mergedFrom, ...decision } = a;
  return JSON.stringify(decision);
}

/** True for the same decision or a concurrent merge extension (superset ids/mergedFrom) only. */
function isMergeCompatible(prev: Allocation, next: Allocation): boolean {
  if (decisionShape(prev) !== decisionShape(next)) return false;
  if ((prev.requestIds[0] ?? '') !== (next.requestIds[0] ?? '')) return false;
  if (!prev.requestIds.every(id => next.requestIds.includes(id))) return false;
  if (!(prev.mergedFrom ?? []).every(id => (next.mergedFrom ?? []).includes(id))) return false;
  return true;
}

function terminalOf(events: LedgerEvent[], anchorId: string): string {
  return terminalStates(events).get(anchorId) ?? 'open';
}

function conflict(): Error {
  return new Error('rejudge conflict: ledger changed during rejudge; retry');
}

/**
 * Re-judge one ledger item (CLI rejudge). Reads the LATEST anchor snapshot and latest allocation
 * containing the requested id. If that allocation is a merged DSH burst / N:1 merge anchor, its
 * requestIds, mergedFrom and merge reason suffixes are carried onto the new revision; distinction
 * and all existing routing/policy/cut validation still come from decideAllocation/attachDistinction.
 *
 * Concurrency: the judge and optional LLM prepare are awaited. Before ANY append, the ledger is
 * re-read and the anchor state is revalidated: an unchanged state commits; a concurrent pure merge
 * extension is rebased onto the latest snapshot/revision and merged ids; any other change throws
 * without appending (like daemon commit revalidation). The clock is sampled after await unless the
 * caller injected `now`.
 */
export async function rejudgeById(input: RejudgeByIdInput): Promise<RejudgeByIdResult> {
  if (isBootstrapFrame(input.frame)) throw new Error(BOOTSTRAP_FRAME_REASON);
  const initialEvents = input.ledger.all();
  const initialAlloc = latestAllocationFor(initialEvents, input.id);
  if (!initialAlloc) throw new Error('request not found: ' + input.id);
  const anchorId = initialAlloc.requestIds[0] ?? input.id;
  const initialRequest = latestRequestFor(initialEvents, anchorId);
  if (!initialRequest) throw new Error('request not found: ' + input.id);
  const initialTerminal = terminalOf(initialEvents, anchorId);
  const readyNow = (): boolean => input.readyNow ? input.readyNow() : true;
  if (!readyNow()) throw new Error(ATTN_UNAVAILABLE_REASON);
  const judged = await input.judge(initialRequest);
  if (!readyNow()) throw new Error(ATTN_UNAVAILABLE_REASON);

  const afterJudge = readAnchorState(input.ledger.all(), anchorId);
  if (!afterJudge || !isMergeCompatible(initialAlloc, afterJudge.allocation)) throw conflict();
  if (terminalOf(input.ledger.all(), anchorId) !== initialTerminal && terminalOf(input.ledger.all(), anchorId) !== 'open') throw conflict();
  let base = afterJudge;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (terminalOf(input.ledger.all(), anchorId) !== initialTerminal && terminalOf(input.ledger.all(), anchorId) !== 'open') throw conflict();
    // Sample the decision time AFTER awaited work unless replay/tests injected a fixed clock.
    const now = input.now ?? new Date();
    const { request, allocation, escapes } = reallocateWithJudge(
      base.request, input.frame, judged, input.ledger, now, (base.allocation.revision ?? 1) + 1, true, base.allocation,
    );
    const judgedAt = now.toISOString();
    const distinction = attachDistinction(request, input.frame, allocation, 'llm', { judge: judged, judgeRef: 'judge:' + request.id + ':' + judgedAt });
    let prepared = prepareRequest(request, allocation, input.frame);
    if (input.exposureOut) delete input.exposureOut.prepare;
    if (input.prepareLlm) {
      try { prepared = await input.prepareLlm(request, allocation); } catch { if (input.exposureOut) delete input.exposureOut.prepare; }
    }
    if (input.exposureOut && prepared.engine !== 'llm') delete input.exposureOut.prepare;
    if (!readyNow()) throw new Error(ATTN_UNAVAILABLE_REASON);
    // Commit-time revalidation: never append over a state that moved during any await above.
    const eventsNow = input.ledger.all();
    const current = readAnchorState(eventsNow, anchorId);
    if (!current) throw conflict();
    if (terminalOf(eventsNow, anchorId) !== initialTerminal && terminalOf(eventsNow, anchorId) !== 'open') throw conflict();
    if (sameAnchorState(base, current)) {
      const batch: LedgerEvent[] = [];
      if (input.exposureOut?.judge) batch.push({ kind: 'memory_exposure', at: input.exposureOut.judge.at, requestId: request.id, stage: 'judge', memoryIds: input.exposureOut.judge.memoryIds });
      if (input.exposureOut?.prepare && prepared.engine === 'llm') batch.push({ kind: 'memory_exposure', at: input.exposureOut.prepare.at, requestId: request.id, stage: 'prepare', memoryIds: input.exposureOut.prepare.memoryIds });
      batch.push(
        { kind: 'judge', at: judgedAt, requestId: request.id, judged, frameRef: frameReference(input.frame) },
        { kind: 'allocation', at: allocation.decidedAt, allocation },
        ...allocationCalibrationEvents(allocation, allocation.decidedAt),
      );
      if (allocation.policyRef) batch.push({ kind: 'policy_hit', at: allocation.decidedAt, policyId: allocation.policyRef, requestId: request.id });
      batch.push({ kind: 'escapes', at: allocation.decidedAt, requestId: request.id, hits: escapes });
      batch.push({ kind: 'distinction', at: distinction.at, distinction });
      batch.push({ kind: 'prepared', at: prepared.createdAt, requestId: request.id, prepared, frameRef: frameReference(input.frame) });
      input.ledger.appendAll(batch);
      return { id: request.id, judged, request, allocation, escapes, prepared };
    }
    if (isMergeCompatible(base.allocation, current.allocation)) { base = current; continue; }
    throw conflict();
  }
  throw new Error('rejudge conflict: ledger kept changing during rejudge; retry');
}
