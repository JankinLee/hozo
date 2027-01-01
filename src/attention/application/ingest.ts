import type { EscapeHit } from '../core/escape.js';
import { DSH_BURST_REASON, findDshBurst, findDuplicate, parseDshTurnEndId, type DshBurstMatch } from './merge.js';
import { judgeRequest, type JudgeResult } from './judge.js';
import { attachDistinction } from '../core/distinction.js';
import { prepareRequest, prepareWithModel } from './prepare.js';
import { autonomyAllows, autonomyAudit } from '../core/autonomy.js';
import { isPolicyEffective } from '../core/policy-gate.js';
import { isDeliverableAccept } from '../core/allocation-semantics.js';
import { archivedRequestIds } from '../core/archive.js';
import { allocationCalibrationEvents, decideAllocation } from './autonomy-decision.js';
import { attentionModelReadiness, attentionReadyForFrame } from './model-readiness.js';
import { isBootstrapFrame } from './bootstrap.js';
import { FRAME_PATH, frameReference, loadFrame } from './frame.js';
import type { Ledger } from '../infrastructure/ledger.js';
import type { Allocation, AttentionRequest, Frame, LedgerEvent, PreparedAction } from '../core/types.js';

export interface IngestOptions {
  judge?: boolean;
  model?: any;
  modelId?: string;
  prepareModel?: any;
  prepareModelId?: string;
  /** Explicit override for tests/callers; default is the live Judge+Prepare readiness. */
  modelReady?: boolean;
  /** Blocking source decisions set false: if readiness vanishes, do not write a held record. */
  holdWhenUnready?: boolean;
  /** Live Frame supplier: re-read the Frame on readiness checks after model awaits (daemon/CLI callers). */
  frameNow?: () => Frame;
}

export type IngestResult =
  | { kind: 'held'; requestId: string; reason: 'model_unavailable' | 'frame_not_defined' }
  | { kind: 'merged'; requestId: string; into: string; burst?: boolean }
  | { kind: 'not_managed'; requestId: string; boundary: 'notManaged'; boundaryItem?: string }
  | { kind: 'archived'; requestId: string }
  | { kind: 'abandoned'; requestId: string }
  | { kind: 'ingested'; request: AttentionRequest; allocation: Allocation; escapes: EscapeHit[]; judge?: JudgeResult; prepared?: PreparedAction };

/** First (original) request_received snapshot for an id; later snapshots of an anchor may be merged amendments. */
function firstRequestSnapshot(events: LedgerEvent[], id: string): AttentionRequest | undefined {
  for (const e of events) if (e.kind === 'request_received' && e.request.id === id) return e.request;
  return undefined;
}

/** Full text a single member contributed: complete evidence when its preview was truncated, else its summary. */
function memberFullText(request: AttentionRequest): string {
  return request.evidenceText ?? request.summary;
}

/**
 * Active-snapshot evidence for a merged unit. Only attached when at least one member carried complete
 * evidence beyond its 400-char display preview (short-only merges keep the old snapshot shape). Each
 * member's complete text is labelled once and in allocation order, so merging never silently drops
 * evidenceText or re-truncates it via the latest member's preview.
 */
function mergedMemberEvidenceText(members: AttentionRequest[]): string | undefined {
  if (!members.some(member => typeof member.evidenceText === 'string' && member.evidenceText.length > 0)) return undefined;
  return members.map((member, index) => {
    const turn = parseDshTurnEndId(member.id)?.turn;
    const label = member.source === 'dsh' && turn ? 'DSH turn ' + turn : 'source item ' + (index + 1);
    return '[' + label + ']\n' + memberFullText(member);
  }).join('\n\n');
}

/**
 * DSH same-session turn_end burst: fold a consecutive outcome turn_end into the anchor allocation
 * (see findDshBurst in merge.ts for the exact cutoffs) without mutating or dropping any ledger data.
 *
 * Audit trail appended: the raw incoming request_received, a merge event listing every folded id,
 * an append-only amended request_received snapshot for the anchor (latest summary + evidence union,
 * because read models take the last request_received per id), the re-allocated anchor allocation +
 * distinction at the next revision, a re-prepared card from the latest content, and a P-ATTN-04 hit.
 * The incoming request never gets its own allocation, so it cannot show up as another card.
 */
function coalesceDshBurst(
  request: AttentionRequest,
  burst: DshBurstMatch,
  frame: Frame,
  ledger: Ledger,
  events: LedgerEvent[],
  canPrepare: boolean,
): IngestResult {
  const now = new Date().toISOString();
  const at = request.receivedAt ?? now;
  const evidenceRefs = [...new Set([...(request.evidenceRefs ?? []), ...(burst.anchorRequest.evidenceRefs ?? [])])];
  // Rebuild every member's own text from the append-only ledger (first snapshot per id) plus the
  // incoming turn, so successive bursts keep all earlier full evidence instead of only the latest.
  const burstMembers = [...burst.requestIds.map(id => firstRequestSnapshot(events, id)), request]
    .filter((member): member is AttentionRequest => member !== undefined);
  const burstEvidenceText = mergedMemberEvidenceText(burstMembers);
  const amended: AttentionRequest = {
    ...request,
    id: burst.anchorId,
    receivedAt: burst.anchorRequest.receivedAt ?? at,
    ...(evidenceRefs.length ? { evidenceRefs } : {}),
    ...(burstEvidenceText ? { evidenceText: burstEvidenceText } : {}),
    sourceRef: {
      ...(request.sourceRef ?? {}),
      burst: { into: burst.anchorId, requestIds: [...burst.requestIds, request.id] },
    },
  };
  const existing = [...events].reverse().find(
    (e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(burst.anchorId),
  );
  if (!existing) throw new Error('DSH burst anchor allocation missing: ' + burst.anchorId);
  const merged: Allocation = {
    ...existing.allocation,
    requestIds: [...new Set([...existing.allocation.requestIds, request.id])],
    mergedFrom: [...new Set([...(existing.allocation.mergedFrom ?? []), request.id])],
    revision: (existing.allocation.revision ?? 1) + 1,
    decidedAt: now,
    reason: existing.allocation.reason + ' | ' + DSH_BURST_REASON,
  };
  // Preserve the anchor's judge basis when it already has a judge snapshot: the coalesced
  // distinction keeps the judge rationale/ref (and llm basis when the previous cut was llm)
  // instead of downgrading the merged item to a plain rule cut.
  const lastJudge = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'judge' }> => e.kind === 'judge' && e.requestId === burst.anchorId);
  const previousDistinction = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'distinction' }> => e.kind === 'distinction' && e.distinction.requestId === burst.anchorId);
  const judgeBasis = lastJudge && previousDistinction?.kind === 'distinction' && previousDistinction.distinction.basis === 'llm' ? 'llm' : 'rule';
  const distinction = attachDistinction(amended, frame, merged, judgeBasis, lastJudge ? { judge: lastJudge.judged, judgeRef: 'judge:' + burst.anchorId + ':' + lastJudge.at } : undefined);
  const batch: LedgerEvent[] = [
    { kind: 'request_received', at, request },
    { kind: 'merge', at: now, requestIds: [...burst.requestIds, request.id], into: burst.anchorId },
    { kind: 'request_received', at, request: amended },
    { kind: 'allocation', at: merged.decidedAt, allocation: merged },
    { kind: 'distinction', at: distinction.at, distinction },
  ];
  if (canPrepare) {
    const prepared = prepareRequest(amended, merged, frame);
    prepared.autonomy = autonomyAudit(frame, 'prepare_context');
    batch.push({ kind: 'prepared', at: prepared.createdAt, requestId: burst.anchorId, prepared, frameRef: frameReference(frame) });
  }
  batch.push({ kind: 'policy_hit', at: now, policyId: 'P-ATTN-04', requestId: request.id });
  ledger.appendAll(batch);
  return { kind: 'merged', requestId: request.id, into: burst.anchorId, burst: true };
}

const ingestInFlight = new Map<string, Promise<IngestResult>>();

/** Serialize concurrent ingests of the same request id (and ledger path) onto one decision/write. */
export function ingestRequest(
  request: AttentionRequest,
  frame: Frame,
  ledger: Ledger,
  opts: IngestOptions = {},
): Promise<IngestResult> {
  const key = ledger.filePath + '\u0000' + request.id;
  const running = ingestInFlight.get(key);
  if (running) return running;
  const work = ingestRequestOnce(request, frame, ledger, opts);
  let tracked: Promise<IngestResult>;
  tracked = work.finally(() => { if (ingestInFlight.get(key) === tracked) ingestInFlight.delete(key); });
  ingestInFlight.set(key, tracked);
  return tracked;
}

async function ingestRequestOnce(
  request: AttentionRequest,
  frame: Frame,
  ledger: Ledger,
  opts: IngestOptions = {},
): Promise<IngestResult> {
  if (!request.id || !request.summary) throw new Error('request requires id, summary');
  request.receivedAt = request.receivedAt ?? new Date().toISOString();
  const frameFilePath = (frame as unknown as Record<symbol, unknown>)[FRAME_PATH];
  const liveFrame = opts.frameNow ?? (typeof frameFilePath === 'string' ? () => loadFrame(frameFilePath) : undefined);
  const readinessNow = (): boolean => {
    let current: Frame;
    try { current = liveFrame ? liveFrame() : frame; } catch { return false; }
    return attentionReadyForFrame(current, opts.modelReady ?? attentionModelReadiness().ready);
  };
  const attnReady = readinessNow();
  const canPrepare = attnReady && autonomyAllows(frame, 'prepare_context');

  const events = ledger.all();
  // Archived ids never re-enter allocation/delivery; redelivery is an audited no-op for the archive overlay.
  if (archivedRequestIds(events).has(request.id)) return { kind: 'archived', requestId: request.id };
  const priorRequest = events.some(e => e.kind === 'request_received' && e.request.id === request.id);
  const priorAllocation = events.some(e => e.kind === 'allocation' && e.allocation.requestIds.includes(request.id));
  if (priorAllocation) {
    // Repair a request that was recorded with an allocation but lost its request snapshot.
    if (!priorRequest) ledger.append({ kind: 'request_received', at: request.receivedAt ?? new Date().toISOString(), request });
    return { kind: 'merged', requestId: request.id, into: request.id };
  }
  const priorHeld = events.some(e => e.kind === 'held' && e.requestId === request.id);
  if (priorHeld) {
    // A held id stays held even when Hozo becomes ready later: redelivery must not auto-surface it.
    // Only an explicit release (which writes an allocation) or archive moves it forward.
    const reason = isBootstrapFrame(frame) ? 'frame_not_defined' as const : 'model_unavailable' as const;
    return { kind: 'held', requestId: request.id, reason };
  }
  // Hozo is not ready: keep the source event auditable, but do not create an attention allocation.
  // A later A_attn pass evaluates held items; releasing/archiving is explicit and never automatic.
  // Blocking source decisions must remain unclaimed with no ledger trace when readiness disappears.
  const holdNow = (): IngestResult => {
    let reasonFrame = frame;
    if (liveFrame) { try { reasonFrame = liveFrame(); } catch { /* unreadable Frame counts as not ready */ } }
    const reason = isBootstrapFrame(reasonFrame) ? 'frame_not_defined' as const : 'model_unavailable' as const;
    if (opts.holdWhenUnready === false) return { kind: 'held', requestId: request.id, reason };
    const current = ledger.all();
    if (current.some(e => e.kind === 'held' && e.requestId === request.id)) return { kind: 'held', requestId: request.id, reason };
    const heldAt = new Date().toISOString();
    const batch: LedgerEvent[] = [];
    if (!current.some(e => e.kind === 'request_received' && e.request.id === request.id)) batch.push({ kind: 'request_received', at: request.receivedAt ?? heldAt, request });
    batch.push({ kind: 'held', at: heldAt, requestId: request.id, reason });
    ledger.appendAll(batch);
    return { kind: 'held', requestId: request.id, reason };
  };
  if (!attnReady) return holdNow();
  // A prior request_received without any allocation is a half-written record: fall through and complete it.
  // Without both LLM stages no deterministic A_attn routing/cuts run: no burst/duplicate merge.
  const mergePolicyConfirmed = attnReady && request.noMerge !== true && isPolicyEffective(frame, 'P-ATTN-04');
  const burst = mergePolicyConfirmed ? findDshBurst(request, events, { frame }) : null;
  if (burst) return coalesceDshBurst(request, burst, frame, ledger, events, canPrepare);
  const duplicate = mergePolicyConfirmed ? findDuplicate(request, events) : null;
  if (duplicate) {
    const now = new Date().toISOString();
    const targetId = duplicate.allocationRequestIds[0];
    const target = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === targetId);
    const existing = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(targetId));
    const batch: LedgerEvent[] = [
      { kind: 'request_received', at: request.receivedAt ?? now, request },
      { kind: 'merge', at: now, requestIds: [...duplicate.allocationRequestIds, request.id], into: targetId },
    ];
    if (target && existing) {
      // Preserve complete evidence from every merged member on the anchor's latest snapshot; without
      // any evidenceText this is a no-op and the ledger shape stays exactly as before.
      const duplicateMembers = [...duplicate.allocationRequestIds.map(id => firstRequestSnapshot(events, id)), request]
        .filter((member): member is AttentionRequest => member !== undefined);
      const duplicateEvidenceText = mergedMemberEvidenceText(duplicateMembers);
      const amendedTarget = duplicateEvidenceText ? { ...target.request, evidenceText: duplicateEvidenceText } : target.request;
      if (duplicateEvidenceText) batch.push({ kind: 'request_received', at: now, request: amendedTarget });
      const merged: Allocation = {
        ...existing.allocation,
        requestIds: [...new Set([...existing.allocation.requestIds, request.id])],
        mergedFrom: [...new Set([...existing.allocation.mergedFrom, request.id])],
        revision: (existing.allocation.revision ?? 1) + 1,
        decidedAt: now,
        reason: existing.allocation.reason + ' | N:1 merge',
      };
      const distinction = attachDistinction(amendedTarget, frame, merged, 'rule');
      batch.push({ kind: 'allocation', at: merged.decidedAt, allocation: merged });
      batch.push({ kind: 'distinction', at: distinction.at, distinction });
      if (canPrepare) {
        const mergedPrepared = prepareRequest(amendedTarget, merged, frame);
        mergedPrepared.autonomy = autonomyAudit(frame, 'prepare_context');
        batch.push({ kind: 'prepared', at: mergedPrepared.createdAt, requestId: targetId, prepared: mergedPrepared, frameRef: frameReference(frame) });
      }
    }
    batch.push({ kind: 'policy_hit', at: now, policyId: 'P-ATTN-04', requestId: request.id });
    ledger.appendAll(batch);
    return { kind: 'merged', requestId: request.id, into: targetId };
  }

  let judged: JudgeResult | undefined;
  let judgeExposure: { memoryIds: string[]; at: string } | undefined;
  let prepareExposure: { memoryIds: string[]; at: string } | undefined;
  if (opts.judge && attnReady) {
    judged = await judgeRequest(opts.model, request, frame, opts.modelId, ledger, {
      deferExposure: (memoryIds, at) => { if (memoryIds.length) judgeExposure = { memoryIds, at }; },
    });
    // Readiness can vanish while the Judge model is awaited. Never commit an allocation for an unready frame.
    if (!readinessNow()) return holdNow();
    if (judged.boundary === 'notManaged') {
      // Judge ran before any request record exists: a notManaged request must not enter the ledger.
      return { kind: 'not_managed', requestId: request.id, boundary: 'notManaged', ...(judged.boundaryItem ? { boundaryItem: judged.boundaryItem } : {}) };
    }
    request.class = judged.class;
    request.priority = judged.priority;
    request.kind = judged.kind ?? request.kind;
  } else if (!request.class && attnReady) {
    throw new Error('request requires class (or judge)');
  }
  request.priority = request.priority ?? 1;

  const decision = decideAllocation({ request, frame, events: ledger.all(), judged, now: new Date(), modelReady: attnReady });
  request = decision.request;
  const allocation = decision.allocation;
  const escapes = decision.escapes;
  const policyRef = allocation.policyRef;
  const distinctionBasis = judged && opts.model ? 'llm' : 'rule';
  const distinction = attachDistinction(request, frame, allocation, distinctionBasis, { judge: judged, judgeRef: judged ? 'judge:' + request.id + ':' + allocation.decidedAt : undefined });

  let prepared: PreparedAction | undefined;
  if (canPrepare) {
    prepared = prepareRequest(request, allocation, frame);
    if (opts.prepareModel && isDeliverableAccept(allocation)) {
      try {
        prepared = await prepareWithModel(request, allocation, frame, opts.prepareModel, opts.prepareModelId, ledger, {
          deferExposure: (memoryIds, at) => { if (memoryIds.length) prepareExposure = { memoryIds, at }; },
        });
      } catch {
        prepareExposure = undefined;
        // keep template fallback
      }
    }
  }

  // Readiness can also vanish while the Prepare model is awaited; commit held (or nothing) instead.
  if (!readinessNow()) return holdNow();
  if (prepared) prepared.autonomy = autonomyAudit(frame, 'prepare_context', true);
  const batch: LedgerEvent[] = [
    { kind: 'request_received', at: request.receivedAt ?? new Date().toISOString(), request },
  ];
  if (judgeExposure) batch.push({ kind: 'memory_exposure', at: judgeExposure.at, requestId: request.id, stage: 'judge', memoryIds: judgeExposure.memoryIds });
  if (judged) batch.push({ kind: 'judge', at: allocation.decidedAt, requestId: request.id, judged, frameRef: frameReference(frame) });
  batch.push({ kind: 'allocation', at: allocation.decidedAt, allocation }, ...allocationCalibrationEvents(allocation, allocation.decidedAt));
  if (escapes.length) batch.push({ kind: 'escapes', at: allocation.decidedAt, requestId: request.id, hits: escapes });
  batch.push({ kind: 'distinction', at: distinction.at, distinction });
  if (prepareExposure && prepared?.engine === 'llm') batch.push({ kind: 'memory_exposure', at: prepareExposure.at, requestId: request.id, stage: 'prepare', memoryIds: prepareExposure.memoryIds });
  if (prepared) batch.push({ kind: 'prepared', at: prepared.createdAt, requestId: request.id, prepared, frameRef: frameReference(frame) });
  if (policyRef) batch.push({ kind: 'policy_hit', at: allocation.decidedAt, policyId: policyRef, requestId: request.id });
  ledger.appendAll(batch);
  return prepared ? { kind: 'ingested', request, allocation, escapes, judge: judged, prepared } : { kind: 'ingested', request, allocation, escapes, judge: judged };
}
