import { decideAllocation } from './autonomy-decision.js';
import { carryMergedAllocation, hasMergedMetadata } from './merge.js';
import type { Ledger } from '../infrastructure/ledger.js';
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot } from '../core/types.js';
import type { EscapeHit } from '../core/escape.js';

export interface ReallocResult {
  request: AttentionRequest;
  allocation: Allocation;
  escapes: EscapeHit[];
}

export function reallocateWithJudge(
  request: AttentionRequest,
  frame: Frame,
  judged: JudgeSnapshot,
  ledger: Ledger,
  now = new Date(),
  revision = 1,
  modelReady = true,
  /** Latest existing allocation (e.g. merged anchor) whose join metadata must be preserved. */
  carryFrom?: Allocation,
): ReallocResult {
  const decision = decideAllocation({ request, frame, events: ledger.all(), judged, now, revision, modelReady });
  if (carryFrom && hasMergedMetadata(carryFrom)) {
    decision.allocation = carryMergedAllocation(decision.allocation, carryFrom);
  }
  return { request: decision.request, allocation: decision.allocation, escapes: decision.escapes };
}
