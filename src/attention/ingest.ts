import type { EscapeHit } from './core/escape.js';
import { DSH_BURST_REASON, findDshBurst, findDuplicate, type DshBurstMatch } from './merge.js';
import { judgeRequest, type JudgeResult } from './judge.js';
import { attachDistinction } from './core/distinction.js';
import { prepareRequest, prepareWithModel } from './prepare.js';
import { autonomyAllows, autonomyAudit } from './core/autonomy.js';
import { isPolicyConfirmed } from './core/policy-gate.js';
import { appendAllocationWithCalibration, decideAllocation } from './autonomy-decision.js';
import { attentionModelReadiness } from './model-readiness.js';
import type { Ledger } from './ledger.js';
import type { Allocation, AttentionRequest, Frame, LedgerEvent, PreparedAction } from './core/types.js';

export interface IngestOptions {
  judge?: boolean;
  model?: any;
  modelId?: string;
  prepareModel?: any;
  prepareModelId?: string;
  /** Explicit override for tests/callers; default is the live Judge+Prepare readiness. */
  modelReady?: boolean;
}

export type IngestResult =
  | { kind: 'merged'; requestId: string; into: string; burst?: boolean }
  | { kind: 'ingested'; request: AttentionRequest; allocation: Allocation; escapes: EscapeHit[]; judge?: JudgeResult; prepared?: PreparedAction };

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
  ledger.append({ kind: 'request_received', at, request });
  ledger.append({ kind: 'merge', at: now, requestIds: [...burst.requestIds, request.id], into: burst.anchorId });
  const evidenceRefs = [...new Set([...(request.evidenceRefs ?? []), ...(burst.anchorRequest.evidenceRefs ?? [])])];
  const amended: AttentionRequest = {
    ...request,
    id: burst.anchorId,
    receivedAt: burst.anchorRequest.receivedAt ?? at,
    ...(evidenceRefs.length ? { evidenceRefs } : {}),
    sourceRef: {
      ...(request.sourceRef ?? {}),
      burst: { into: burst.anchorId, requestIds: [...burst.requestIds, request.id] },
    },
  };
  ledger.append({ kind: 'request_received', at, request: amended });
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
  ledger.append({ kind: 'allocation', at: merged.decidedAt, allocation: merged });
  ledger.append({ kind: 'distinction', at: distinction.at, distinction });
  if (canPrepare) {
    const prepared = prepareRequest(amended, merged, frame);
    prepared.autonomy = autonomyAudit(frame, 'prepare_context');
    ledger.append({ kind: 'prepared', at: prepared.createdAt, requestId: burst.anchorId, prepared });
  }
  ledger.append({ kind: 'policy_hit', at: now, policyId: 'P-ATTN-04', requestId: request.id });
  return { kind: 'merged', requestId: request.id, into: burst.anchorId, burst: true };
}

export async function ingestRequest(
  request: AttentionRequest,
  frame: Frame,
  ledger: Ledger,
  opts: IngestOptions = {},
): Promise<IngestResult> {
  if (!request.id || !request.summary) throw new Error('request requires id, summary');
  request.receivedAt = request.receivedAt ?? new Date().toISOString();
  const attnReady = opts.modelReady ?? attentionModelReadiness().ready;
  const canPrepare = attnReady && autonomyAllows(frame, 'prepare_context');

  const events = ledger.all();
  if (events.some(e => e.kind === 'request_received' && e.request.id === request.id)) {
    return { kind: 'merged', requestId: request.id, into: request.id };
  }
  // Without both LLM stages no deterministic A_attn routing/cuts run: no burst/duplicate merge.
  const mergePolicyConfirmed = attnReady && request.noMerge !== true && isPolicyConfirmed(frame, 'P-ATTN-04');
  const burst = mergePolicyConfirmed ? findDshBurst(request, events, { frame }) : null;
  if (burst) return coalesceDshBurst(request, burst, frame, ledger, events, canPrepare);
  const duplicate = mergePolicyConfirmed ? findDuplicate(request, events) : null;
  if (duplicate) {
    ledger.append({ kind: 'request_received', at: request.receivedAt ?? new Date().toISOString(), request });
    ledger.append({
      kind: 'merge',
      at: new Date().toISOString(),
      requestIds: [...duplicate.allocationRequestIds, request.id],
      into: duplicate.allocationRequestIds[0],
    });
    const targetId = duplicate.allocationRequestIds[0];
    const target = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === targetId);
    const existing = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(targetId));
    if (target && existing) {
      const merged: Allocation = {
        ...existing.allocation,
        requestIds: [...new Set([...existing.allocation.requestIds, request.id])],
        mergedFrom: [...new Set([...existing.allocation.mergedFrom, request.id])],
        revision: (existing.allocation.revision ?? 1) + 1,
        decidedAt: new Date().toISOString(),
        reason: existing.allocation.reason + ' | N:1 merge',
      };
      const distinction = attachDistinction(target.request, frame, merged, 'rule');
      ledger.append({ kind: 'allocation', at: merged.decidedAt, allocation: merged });
      ledger.append({ kind: 'distinction', at: distinction.at, distinction });
      if (canPrepare) {
        const mergedPrepared = prepareRequest(target.request, merged, frame);
        mergedPrepared.autonomy = autonomyAudit(frame, 'prepare_context');
        ledger.append({ kind: 'prepared', at: mergedPrepared.createdAt, requestId: targetId, prepared: mergedPrepared });
      }
    }
    ledger.append({ kind: 'policy_hit', at: new Date().toISOString(), policyId: 'P-ATTN-04', requestId: request.id });
    return { kind: 'merged', requestId: request.id, into: targetId };
  }

  let judged: JudgeResult | undefined;
  if (opts.judge && attnReady) {
    judged = await judgeRequest(opts.model, request, frame, opts.modelId, ledger);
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
    if (opts.prepareModel && allocation.disposition === 'accept') {
      try {
        prepared = await prepareWithModel(request, allocation, frame, opts.prepareModel, opts.prepareModelId, ledger);
      } catch {
        // keep template fallback
      }
    }
  }

  if (prepared) prepared.autonomy = autonomyAudit(frame, 'prepare_context', attnReady);
  ledger.append({ kind: 'request_received', at: request.receivedAt ?? new Date().toISOString(), request });
  if (judged) ledger.append({ kind: 'judge', at: allocation.decidedAt, requestId: request.id, judged });
  ledger.append({ kind: 'allocation', at: allocation.decidedAt, allocation });
  appendAllocationWithCalibration(ledger, allocation, allocation.decidedAt);
  if (escapes.length) ledger.append({ kind: 'escapes', at: allocation.decidedAt, requestId: request.id, hits: escapes });
  ledger.append({ kind: 'distinction', at: distinction.at, distinction });
  if (prepared) ledger.append({ kind: 'prepared', at: prepared.createdAt, requestId: request.id, prepared });
  if (policyRef) ledger.append({ kind: 'policy_hit', at: allocation.decidedAt, policyId: policyRef, requestId: request.id });
  return prepared ? { kind: 'ingested', request, allocation, escapes, judge: judged, prepared } : { kind: 'ingested', request, allocation, escapes, judge: judged };
}
