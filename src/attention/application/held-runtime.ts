import type { Allocation, AttentionRequest, Frame, JudgeSnapshot, LedgerEvent, PreparedAction } from '../core/types.js';
import type { Ledger } from '../infrastructure/ledger.js';
import { heldFrameCheck, heldState } from './held.js';
import { allocationCalibrationEvents, decideAllocation, effectiveRequest } from './autonomy-decision.js';
import { attachDistinction } from '../core/distinction.js';
import { prepareRequest, prepareWithModel } from './prepare.js';
import { judgeRequest } from './judge.js';
import { autonomyAllows, autonomyAudit } from '../core/autonomy.js';
import { attentionReadyForFrame } from './model-readiness.js';
import { isDeliverableAccept } from '../core/allocation-semantics.js';
import { frameReference, sameFrameReference } from './frame.js';

export interface HeldEvaluateInput {
  ledger: Ledger;
  frame: Frame;
  now?: Date;
  limit?: number;
  judgeFn?: (request: AttentionRequest, frame: Frame) => Promise<JudgeSnapshot>;
  judgeModel?: any;
  judgeModelId?: string;
  prepareModel?: any;
  prepareModelId?: string;
  /** Live Frame re-read; evaluations and releases must use the latest on-disk Frame (defaults to input.frame). */
  frameNow?: () => Frame;
  /** Live readiness recheck (defaults to the supplied Frame + current model readiness). */
  readyNow?: () => boolean;
  /** Progress pulse for long-running real model batches (e.g., daemon heartbeat refresh). */
  onProgress?: () => void;
}

export interface HeldEvaluateResult { evaluated: number; remaining: number; errors: number; }

function lastJudgeEvent(events: LedgerEvent[], requestId: string): Extract<LedgerEvent, { kind: 'judge' }> | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind === 'judge' && event.requestId === requestId) return event;
  }
  return undefined;
}

/**
 * Evaluate held/unprocessed requests with real A_attn participation before any user release.
 * Judge runs first; allocation/prepare previews are stored in a `held_eval` event and remain
 * non-surfaced. Bounded per call so enabling a model never auto-floods attention or token spend.
 */
export async function evaluateHeldRequests(input: HeldEvaluateInput): Promise<HeldEvaluateResult> {
  const now = input.now ?? new Date();
  const limit = Math.max(1, Math.min(20, Math.floor(input.limit ?? 4)));
  const frameNow = input.frameNow ?? (() => input.frame);
  const readyNow = input.readyNow ?? (() => { try { return attentionReadyForFrame(frameNow()); } catch { return false; } });
  const state = heldState(input.ledger.all());
  const pending = state.items.filter(item => !item.legacy && !item.evaluated && item.request && item.reason !== undefined);
  let evaluated = 0;
  let errors = 0;
  if (!readyNow()) return { evaluated, remaining: state.pendingEvaluation, errors };
  for (const item of pending.slice(0, limit)) {
    input.onProgress?.();
    if (!readyNow()) break;
    const request = item.request;
    if (!request) continue;
    const evalFrame = frameNow();
    const evalFrameRef = frameReference(evalFrame);
    try {
      let judged: JudgeSnapshot;
      let judgeExposure: { memoryIds: string[]; at: string } | undefined;
      let prepareExposure: { memoryIds: string[]; at: string } | undefined;
      if (input.judgeFn) {
        judged = await input.judgeFn(request, evalFrame);
      } else if (input.judgeModel) {
        judged = await judgeRequest(input.judgeModel, request, evalFrame, input.judgeModelId, input.ledger, {
          deferExposure: (memoryIds, at) => { if (memoryIds.length) judgeExposure = { memoryIds, at }; },
        });
      } else {
        break;
      }
      input.onProgress?.();
      // Readiness or the Frame contract can change while the Judge is awaited: keep the item for a later tick.
      if (!readyNow() || !sameFrameReference(frameReference(frameNow()), evalFrameRef)) break;
      const decision = decideAllocation({ request, frame: evalFrame, events: input.ledger.all(), judged, now, modelReady: true });
      let prepared: PreparedAction | undefined;
      if (isDeliverableAccept(decision.allocation) && autonomyAllows(evalFrame, 'prepare_context')) {
        prepared = prepareRequest(decision.request, decision.allocation, evalFrame);
        if (input.prepareModel) {
          try {
            prepared = await prepareWithModel(decision.request, decision.allocation, evalFrame, input.prepareModel, input.prepareModelId, input.ledger, {
              deferExposure: (memoryIds, at) => { if (memoryIds.length) prepareExposure = { memoryIds, at }; },
            });
          } catch {
            prepareExposure = undefined;
            /* keep template fallback */
          }
        }
        prepared.autonomy = autonomyAudit(evalFrame, 'prepare_context', true);
      }
      input.onProgress?.();
      // Readiness or the Frame can change while Prepare is awaited; do not persist a partial evaluation.
      if (!readyNow() || !sameFrameReference(frameReference(frameNow()), evalFrameRef)) break;
      const at = new Date().toISOString();
      // judgeRequest() records spans only; both judgeFn and judgeModel paths persist the snapshot, and it is
      // committed atomically with held_eval so release can always reuse it.
      input.ledger.appendAll([
        ...(judgeExposure ? [{ kind: 'memory_exposure' as const, at: judgeExposure.at, requestId: request.id, stage: 'judge' as const, memoryIds: judgeExposure.memoryIds }] : []),
        ...(prepareExposure && prepared?.engine === 'llm' ? [{ kind: 'memory_exposure' as const, at: prepareExposure.at, requestId: request.id, stage: 'prepare' as const, memoryIds: prepareExposure.memoryIds }] : []),
        { kind: 'judge', at, requestId: request.id, judged, frameRef: evalFrameRef },
        { kind: 'held_eval', at, requestId: request.id, allocation: decision.allocation, ...(prepared ? { prepared } : {}), frameRef: evalFrameRef },
      ]);
      input.onProgress?.();
      evaluated++;
    } catch (error) {
      errors++;
      const message = error instanceof Error ? error.message : String(error);
      console.error('[attentiond] held evaluation failed for ' + request.id + ': ' + message);
      // Never leave a ready-mode evaluation silently stuck in held: record an append-only needs_repair transition,
      // which removes it from the held set and surfaces it as an anomaly record for the user.
      try {
        input.ledger.append({ kind: 'held_transition', at: new Date().toISOString(), requestId: request.id, from: 'held', outcome: 'needs_repair', by: 'a_hozo', reason: ('evaluation failed: ' + message).slice(0, 300) });
      } catch { /* the next tick retries the same item */ }
    }
  }
  const after = heldState(input.ledger.all());
  return { evaluated, remaining: after.pendingEvaluation, errors };
}

export interface HeldReleaseResult { released: number; skipped: number; blocked: number; }

function currentAllocation(events: LedgerEvent[], requestId: string): Allocation | undefined {
  let latest: Allocation | undefined;
  for (const event of events) {
    if (event.kind === 'allocation' && event.allocation.requestIds.includes(requestId)) {
      if (!latest || (event.allocation.revision ?? 0) >= (latest.revision ?? 0)) latest = event.allocation;
    }
  }
  return latest;
}

/**
 * Explicitly release evaluated held items into the normal attention surface. Uses the stored Judge
 * snapshot (no new model call) to re-run allocation at release time, then appends allocation,
 * distinction, prepared and held_release events in one batch. Un-evaluated items are skipped.
 */
export function releaseHeldRequests(input: { ledger: Ledger; frame: Frame; requestIds?: string[]; now?: Date }): HeldReleaseResult {
  const now = input.now ?? new Date();
  const events = input.ledger.all();
  const state = heldState(events);
  const wanted = input.requestIds ? new Set(input.requestIds) : null;
  // Release is synchronous: one fresh Frame snapshot is used for every item, so a large blocked
  // backlog cannot trigger one full YAML parse/hash per item. Callers re-read before entering.
  const releaseFrame = input.frame;
  const releaseFrameRef = frameReference(releaseFrame);
  let released = 0;
  let skipped = 0;
  let blocked = 0;
  for (const item of state.items) {
    if (item.legacy) continue;
    if (wanted && !wanted.has(item.id)) continue;
    if (!item.evaluated || !item.request) { skipped++; continue; }
    const judgeEvent = lastJudgeEvent(events, item.id);
    if (!judgeEvent) { skipped++; continue; }
    // Fail closed: a held preview is valid only for the Frame that produced it. Keep the item held
    // (without auto-rejudging) when either recorded ref is missing, the refs disagree, or the Frame changed.
    if (heldFrameCheck(item, releaseFrame, releaseFrameRef).blocked) { blocked++; skipped++; continue; }
    const existing = currentAllocation(events, item.id);
    const decision = decideAllocation({ request: item.request, frame: releaseFrame, events, judged: judgeEvent.judged, now, revision: (existing?.revision ?? 0) + 1, modelReady: true });
    const allocation = decision.allocation;
    const distinction = attachDistinction(decision.request, releaseFrame, allocation, 'llm', { judge: judgeEvent.judged, judgeRef: 'judge:' + item.id + ':' + judgeEvent.at });
    // A preview from held_eval is only valid while the release-time allocation still accepts the request.
    const prepared = isDeliverableAccept(allocation) && autonomyAllows(releaseFrame, 'prepare_context')
      ? (item.prepared ?? prepareRequest(decision.request, allocation, releaseFrame))
      : undefined;
    if (prepared) prepared.autonomy = autonomyAudit(releaseFrame, 'prepare_context', true);
    const batch: LedgerEvent[] = [
      { kind: 'allocation', at: allocation.decidedAt, allocation },
      ...allocationCalibrationEvents(allocation, allocation.decidedAt),
    ];
    if (decision.escapes.length) batch.push({ kind: 'escapes', at: allocation.decidedAt, requestId: item.id, hits: decision.escapes });
    batch.push({ kind: 'distinction', at: distinction.at, distinction });
    if (prepared) batch.push({ kind: 'prepared', at: prepared.createdAt, requestId: item.id, prepared, frameRef: releaseFrameRef });
    if (allocation.policyRef) batch.push({ kind: 'policy_hit', at: allocation.decidedAt, policyId: allocation.policyRef, requestId: item.id });
    batch.push({ kind: 'held_release', at: now.toISOString(), requestId: item.id });
    input.ledger.appendAll(batch);
    released++;
  }
  return { released, skipped, blocked };
}

export interface HeldAdvanceResult { evaluated: number; released: number; adoptedLegacy: number; remaining: number; errors: number; }

/**
 * When A_attn is ready, advance held items into their normal lifecycle: evaluate + auto-release new held,
 * and adopt legacy unavailable allocations by appending a new revision + held_transition (old events untouched).
 * Bounded per tick; failures stay retryable and never become silent source actions.
 */
export async function advanceHeldRequests(input: HeldEvaluateInput): Promise<HeldAdvanceResult> {
  const now = input.now ?? new Date();
  const frameNow = input.frameNow ?? (() => input.frame);
  const readyNow = input.readyNow ?? (() => { try { return attentionReadyForFrame(frameNow()); } catch { return false; } });
  if (!readyNow()) {
    const s = heldState(input.ledger.all());
    return { evaluated: 0, released: 0, adoptedLegacy: 0, remaining: s.newHeld + s.legacy, errors: 0 };
  }
  const evaluated = await evaluateHeldRequests({ ...input, readyNow });
  // Readiness can vanish while Judge/Prepare was awaited; never release pre-evaluated held items in that case.
  const released = readyNow() ? releaseHeldRequests({ ledger: input.ledger, frame: frameNow(), now }).released : 0;
  let adoptedLegacy = 0;
  let errors = evaluated.errors;
  const limit = Math.max(1, Math.min(20, Math.floor(input.limit ?? 4)));
  const failed = new Set<string>();
  let processed = 0;
  while (processed < limit) {
    if (!readyNow()) break;
    const state = heldState(input.ledger.all());
    const item = state.items.find(i => i.legacy && i.request && !failed.has(i.id));
    if (!item || !item.request) break;
    const request = item.request;
    const adoptionFrame = frameNow();
    const adoptionFrameRef = frameReference(adoptionFrame);
    try {
      let judged: JudgeSnapshot;
      let judgeExposure: { memoryIds: string[]; at: string } | undefined;
      if (input.judgeFn) judged = await input.judgeFn(request, adoptionFrame);
      else if (input.judgeModel) {
        judged = await judgeRequest(input.judgeModel, request, adoptionFrame, input.judgeModelId, input.ledger, {
          // Exposure is committed only together with the adoption batch; readiness loss/failure writes nothing.
          deferExposure: (memoryIds, at) => { if (memoryIds.length) judgeExposure = { memoryIds, at }; },
        });
      } else break;
      if (!readyNow() || !sameFrameReference(frameReference(frameNow()), adoptionFrameRef)) break;
      const fresh = input.ledger.all();
      const existing = currentAllocation(fresh, request.id);
      const decision = decideAllocation({ request, frame: adoptionFrame, events: fresh, judged, now, revision: (existing?.revision ?? 1) + 1, modelReady: true });
      const allocation = decision.allocation;
      let prepared: PreparedAction | undefined;
      let prepareExposure: { memoryIds: string[]; at: string } | undefined;
      if (isDeliverableAccept(allocation) && autonomyAllows(adoptionFrame, 'prepare_context')) {
        prepared = prepareRequest(decision.request, allocation, adoptionFrame);
        if (input.prepareModel) {
          try {
            prepared = await prepareWithModel(decision.request, allocation, adoptionFrame, input.prepareModel, input.prepareModelId, input.ledger, {
              deferExposure: (memoryIds, at) => { if (memoryIds.length) prepareExposure = { memoryIds, at }; },
            });
          } catch {
            prepareExposure = undefined;
            /* keep template fallback */
          }
        }
        prepared.autonomy = autonomyAudit(adoptionFrame, 'prepare_context', true);
      }
      // Readiness or the Frame can change while Prepare is awaited; do not persist a partial adoption.
      if (!readyNow() || !sameFrameReference(frameReference(frameNow()), adoptionFrameRef)) break;
      const at = new Date().toISOString();
      const distinction = attachDistinction(decision.request, adoptionFrame, allocation, 'llm', { judge: judged, judgeRef: 'judge:' + request.id + ':' + at });
      const batch: LedgerEvent[] = [
        ...(judgeExposure ? [{ kind: 'memory_exposure' as const, at: judgeExposure.at, requestId: request.id, stage: 'judge' as const, memoryIds: judgeExposure.memoryIds }] : []),
        ...(prepareExposure && prepared?.engine === 'llm' ? [{ kind: 'memory_exposure' as const, at: prepareExposure.at, requestId: request.id, stage: 'prepare' as const, memoryIds: prepareExposure.memoryIds }] : []),
        { kind: 'judge', at, requestId: request.id, judged, frameRef: adoptionFrameRef },
        { kind: 'allocation', at: allocation.decidedAt, allocation },
        ...allocationCalibrationEvents(allocation, allocation.decidedAt),
        ...(decision.escapes.length ? [{ kind: 'escapes' as const, at: allocation.decidedAt, requestId: request.id, hits: decision.escapes }] : []),
        { kind: 'distinction', at: distinction.at, distinction },
        ...(prepared ? [{ kind: 'prepared' as const, at: prepared.createdAt, requestId: request.id, prepared, frameRef: adoptionFrameRef }] : []),
        ...(allocation.policyRef ? [{ kind: 'policy_hit' as const, at: allocation.decidedAt, policyId: allocation.policyRef, requestId: request.id }] : []),
        { kind: 'held_transition', at, requestId: request.id, from: 'legacy_unavailable', outcome: 'admitted', by: 'a_hozo' },
      ];
      input.ledger.appendAll(batch);
      adoptedLegacy++;
      processed++;
    } catch (error) {
      failed.add(request.id);
      errors++;
      const message = error instanceof Error ? error.message : String(error);
      console.error('[attentiond] legacy held adoption failed for ' + request.id + ': ' + message);
      try {
        input.ledger.append({ kind: 'held_transition', at: new Date().toISOString(), requestId: request.id, from: 'legacy_unavailable', outcome: 'needs_repair', by: 'a_hozo', reason: ('legacy adoption failed: ' + message).slice(0, 300) });
      } catch { /* stays legacy held for a later tick */ }
    }
  }
  const after = heldState(input.ledger.all());
  return { evaluated: evaluated.evaluated, released, adoptedLegacy, remaining: after.newHeld + after.legacy, errors };
}
