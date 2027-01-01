import type { Allocation, AttentionRequest, Frame, FrameRef, LedgerEvent, PreparedAction } from '../core/types.js';
import { isAttnUnavailableReason } from '../core/model-readiness.js';
import { frameReference, sameFrameReference } from './frame.js';
import { terminalStates } from '../core/terminal-state.js';

export interface HeldItem {
  id: string;
  request?: AttentionRequest;
  reason: string;
  legacy: boolean;
  evaluated: boolean;
  allocation?: Allocation;
  prepared?: PreparedAction;
  /** Frame identity recorded on the held_eval event (absent on legacy evaluations). */
  frameRef?: FrameRef;
  /** Frame identity recorded on the Judge event used by the preview. */
  judgeFrameRef?: FrameRef;
}

export type HeldFrameBlockCode = 'frame_ref_missing' | 'frame_ref_inconsistent' | 'frame_changed';
export interface HeldFrameCheck {
  blocked: boolean;
  code?: HeldFrameBlockCode;
  stored?: FrameRef;
  current: FrameRef;
}

/** Fail-closed comparison of a held evaluation's Frame identity with the current Frame. */
export function heldFrameCheck(item: Pick<HeldItem, 'frameRef' | 'judgeFrameRef'>, frame: Frame, currentRef?: FrameRef): HeldFrameCheck {
  const current = currentRef ?? frameReference(frame);
  // Both the held preview and the Judge it reuses must be bound to a Frame. Never backfill
  // one side from the other: a malformed/legacy preview must not be relabelled as verified.
  if (!item.frameRef || !item.judgeFrameRef) return { blocked: true, code: 'frame_ref_missing', current };
  if (!sameFrameReference(item.frameRef, item.judgeFrameRef)) return { blocked: true, code: 'frame_ref_inconsistent', current };
  if (!sameFrameReference(item.frameRef, current)) return { blocked: true, code: 'frame_changed', stored: item.frameRef, current };
  return { blocked: false, stored: item.frameRef, current };
}

export interface HeldState {
  items: HeldItem[];
  /** All held or archived ids that must never enter the attention surface. */
  ids: Set<string>;
  archivedIds: Set<string>;
  newHeld: number;
  legacy: number;
  evaluated: number;
  pendingEvaluation: number;
}

/**
 * Read the held/unprocessed projection from the ledger. Held requests have no active allocation and
 * never enter Today focus/pending; legacy records written by older versions with the deterministic
 * `A_attn unavailable ... accept/now` reason are treated as legacy unprocessed unless the user already
 * closed/deferred/resurfaced them. Pure read; no writes.
 */
export function heldState(events: LedgerEvent[]): HeldState {
  const requests = new Map<string, AttentionRequest>();
  const latestAlloc = new Map<string, Allocation>();
  const lastAllocIndex = new Map<string, number>();
  const lastHeld = new Map<string, { index: number; reason: HeldItem['reason'] }>();
  const lastEval = new Map<string, { index: number; allocation: Allocation; prepared?: PreparedAction; frameRef?: FrameRef }>();
  const lastJudgeFrame = new Map<string, { index: number; frameRef: FrameRef }>();
  const lastRelease = new Map<string, number>();
  const lastArchive = new Map<string, number>();
  const lastTransition = new Map<string, { index: number; outcome: string }>();
  events.forEach((event, index) => {
    if (event.kind === 'request_received') requests.set(event.request.id, event.request);
    else if (event.kind === 'allocation') { const id = event.allocation.requestIds[0]; if (id) { latestAlloc.set(id, event.allocation); lastAllocIndex.set(id, index); } }
    else if (event.kind === 'held') lastHeld.set(event.requestId, { index, reason: event.reason });
    else if (event.kind === 'judge' && event.frameRef) lastJudgeFrame.set(event.requestId, { index, frameRef: event.frameRef });
    else if (event.kind === 'held_eval') lastEval.set(event.requestId, { index, allocation: event.allocation, ...(event.prepared ? { prepared: event.prepared } : {}), ...(event.frameRef ? { frameRef: event.frameRef } : {}) });
    else if (event.kind === 'held_release') lastRelease.set(event.requestId, index);
    else if (event.kind === 'held_archive') lastArchive.set(event.requestId, index);
    else if (event.kind === 'archive') { for (const id of event.requestIds) lastArchive.set(id, index); }
    else if (event.kind === 'held_transition') lastTransition.set(event.requestId, { index, outcome: event.outcome });
  });
  const terminal = terminalStates(events);
  const items: HeldItem[] = [];
  const excludedIds = new Set<string>();
  const archivedIds = new Set<string>();
  for (const [id, held] of lastHeld) {
    const released = (lastRelease.get(id) ?? -1) >= held.index;
    const archived = (lastArchive.get(id) ?? -1) >= held.index;
    const allocatedAfter = (lastAllocIndex.get(id) ?? -1) >= held.index;
    if (released || allocatedAfter) continue;
    if (archived) {
      excludedIds.add(id);
      archivedIds.add(id);
      continue;
    }
    // A_hozo transitioned this item out of held (needs_repair is then surfaced as an anomaly record).
    const transition = lastTransition.get(id);
    if (transition && transition.index > held.index) continue;
    const evaluation = lastEval.get(id);
    const evaluated = !!evaluation && evaluation.index > held.index;
    const judgedFrame = lastJudgeFrame.get(id);
    const frameRef = evaluated ? evaluation?.frameRef : undefined;
    const judgeFrameRef = evaluated && judgedFrame && judgedFrame.index > held.index ? judgedFrame.frameRef : undefined;
    items.push({ id, ...(requests.get(id) ? { request: requests.get(id) } : {}), reason: held.reason, legacy: false, evaluated, ...(evaluated && evaluation ? { allocation: evaluation.allocation, ...(evaluation.prepared ? { prepared: evaluation.prepared } : {}) } : {}), ...(frameRef ? { frameRef } : {}), ...(judgeFrameRef ? { judgeFrameRef } : {}) });
    excludedIds.add(id);
  }
  for (const [id, allocation] of latestAlloc) {
    if (lastHeld.has(id)) continue;
    if (!isAttnUnavailableReason(allocation.reason)) continue;
    // A legacy row that A_hozo could not adopt is no longer hidden: it is surfaced as needs-repair.
    const legacyTransition = lastTransition.get(id);
    if (legacyTransition && legacyTransition.index > (lastAllocIndex.get(id) ?? -1)) {
      if (legacyTransition.outcome === 'needs_repair' || legacyTransition.outcome === 'legacy_source_blocked') continue;
    }
    // Legacy unavailable ids are always excluded from the surface, including terminal rows that must not
    // reappear as needs-repair (or as a different bucket) after their old deterministic allocation.
    excludedIds.add(id);
    // Only never-actioned legacy rows remain in the active held list; user-closed/deferred/resurfaced rows keep history.
    if (terminal.get(id) !== undefined) continue;
    // Legacy rows are read-only: they are shown as legacy held and never evaluated, released or archived.
    if ((lastArchive.get(id) ?? -1) >= 0) {
      archivedIds.add(id);
      continue;
    }
    items.push({ id, ...(requests.get(id) ? { request: requests.get(id) } : {}), reason: allocation.reason, legacy: true, evaluated: false, allocation });
  }
  const newItems = items.filter(item => !item.legacy);
  return {
    items,
    ids: excludedIds,
    archivedIds,
    newHeld: newItems.length,
    legacy: items.length - newItems.length,
    evaluated: newItems.filter(item => item.evaluated).length,
    pendingEvaluation: newItems.filter(item => !item.evaluated).length,
  };
}
