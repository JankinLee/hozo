import { copyFileSync } from 'node:fs';
import type { Ledger } from '../infrastructure/ledger.js';
import { appendAllocationWithCalibration, decideAllocation } from './autonomy-decision.js';
import { autonomyAllows, autonomyAudit } from '../core/autonomy.js';
import { isPolicyEffective } from '../core/policy-gate.js';
import { attachDistinction } from '../core/distinction.js';
import { terminalStates } from '../core/terminal-state.js';
import { prepareRequest } from './prepare.js';
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot, LedgerEvent, PreparedAction } from '../core/types.js';
import { isNoAttention } from '../core/allocation-semantics.js';
import { archivedRequestIds } from '../core/archive.js';
import { frameReference } from './frame.js';

/** The exact reason set by the old outcome branch when Frame.policies did not confirm P-ATTN-02. */
export const LEGACY_OUTCOME_POLICY_REASON = 'policy P-ATTN-02 not confirmed: present for human';

export interface LegacyOutcomeCandidate {
  requestId: string;
  previousRevision: number;
  judgedAt: string;
  judged: JudgeSnapshot;
}

export interface LegacyOutcomeSkip { requestId: string; reason: string }

export interface LegacyOutcomeRepairItem {
  requestId: string;
  fromRevision: number;
  toRevision: number;
  from: { disposition: string; form: string; visibility: string; reason: string };
  to: { disposition: string; form: string; visibility: string; reason: string; policyRef?: string };
  judgedAt: string;
}

export interface LegacyOutcomePlan {
  item: LegacyOutcomeRepairItem;
  allocation: Allocation;
  events: LedgerEvent[];
}

export interface LegacyOutcomeRepairOptions {
  /** false/omitted = dry-run plan (no ledger or backup writes). */
  apply?: boolean;
  /** defaults to true when applying; copies the ledger to <ledger>.bak-<timestamp> first. */
  backup?: boolean;
  now?: Date;
  backupStamp?: string;
}

export interface LegacyOutcomeRepairResult {
  applied: boolean;
  candidates: number;
  repaired: LegacyOutcomeRepairItem[];
  skipped: LegacyOutcomeSkip[];
  backupPath?: string;
  note?: string;
}

export interface LegacyOutcomeScan { candidates: LegacyOutcomeCandidate[]; skipped: LegacyOutcomeSkip[] }

function eventRequestId(e: LedgerEvent): string | undefined {
  if (e.kind === 'request_received') return e.request.id;
  if (e.kind === 'allocation') return e.allocation.requestIds[0];
  if (e.kind === 'distinction') return e.distinction.requestId;
  if (e.kind === 'merge') return e.into;
  if (e.kind === 'resolution') return e.resolution.requestId;
  if ('requestId' in e && typeof (e as { requestId?: unknown }).requestId === 'string') return (e as { requestId: string }).requestId;
  return undefined;
}

function latestAllocationMap(events: LedgerEvent[]): Map<string, Allocation> {
  const latest = new Map<string, Allocation>();
  for (const e of events) {
    if (e.kind !== 'allocation') continue;
    const id = e.allocation.requestIds[0];
    if (!id) continue;
    const prev = latest.get(id);
    if (!prev || (e.allocation.revision ?? 0) >= (prev.revision ?? 0)) latest.set(id, e.allocation);
  }
  return latest;
}

function latestJudgeMap(events: LedgerEvent[]): Map<string, { at: string; judged: JudgeSnapshot }> {
  const out = new Map<string, { at: string; judged: JudgeSnapshot }>();
  for (const e of events) if (e.kind === 'judge') out.set(e.requestId, { at: e.at, judged: e.judged });
  return out;
}

function requestMap(events: LedgerEvent[]): Map<string, AttentionRequest> {
  const out = new Map<string, AttentionRequest>();
  for (const e of events) if (e.kind === 'request_received') out.set(e.request.id, e.request);
  return out;
}

/** User-intent / lifecycle events that must keep a request out of automatic re-decision. */
function hasUserTouch(events: LedgerEvent[], requestId: string): boolean {
  if (archivedRequestIds(events).has(requestId)) return true;
  return events.some(e => {
    if (eventRequestId(e) !== requestId) return false;
    if (e.kind === 'defer' || e.kind === 'ignore' || e.kind === 'acted' || e.kind === 'resurface' || e.kind === 'resolution' || e.kind === 'unpull') return true;
    if (e.kind === 'delivery' && e.windowArrival !== true) return true;
    return false;
  });
}

/**
 * Find OPEN, untouched outcome allocations that were only accepted because the old Frame did not confirm
 * P-ATTN-02. Ignored / delivered / acted / resolved / deferred / resurfaced requests are skipped.
 */
export function findLegacyOutcomeCandidates(events: LedgerEvent[]): LegacyOutcomeScan {
  const skipped: LegacyOutcomeSkip[] = [];
  const candidates: LegacyOutcomeCandidate[] = [];
  const latest = latestAllocationMap(events);
  const judges = latestJudgeMap(events);
  const requests = requestMap(events);
  const terminal = terminalStates(events);
  for (const [requestId, allocation] of latest) {
    if (allocation.reason !== LEGACY_OUTCOME_POLICY_REASON) continue;
    if (allocation.disposition !== 'accept' || allocation.form !== 'now') {
      skipped.push({ requestId, reason: 'not-legacy-accept-now' });
      continue;
    }
    const state = terminal.get(requestId);
    if (state !== undefined) { skipped.push({ requestId, reason: 'terminal:' + state }); continue; }
    if (hasUserTouch(events, requestId)) { skipped.push({ requestId, reason: 'user-action' }); continue; }
    if ((allocation.revision ?? 1) > 1 && allocation.pulledNow === true) { skipped.push({ requestId, reason: 'user-pull' }); continue; }
    if (allocation.requestIds.length > 1 || allocation.mergedFrom.length > 0) { skipped.push({ requestId, reason: 'merged' }); continue; }
    if (allocation.learningOptimizationId) { skipped.push({ requestId, reason: 'learned' }); continue; }
    const request = requests.get(requestId);
    if (!request) { skipped.push({ requestId, reason: 'missing-request' }); continue; }
    const judge = judges.get(requestId);
    if (!judge) { skipped.push({ requestId, reason: 'no-judge' }); continue; }
    if (judge.judged.class !== 'outcome') { skipped.push({ requestId, reason: 'judge-class:' + judge.judged.class }); continue; }
    candidates.push({ requestId, previousRevision: allocation.revision ?? 1, judgedAt: judge.at, judged: judge.judged });
  }
  return { candidates, skipped };
}

/**
 * Build the append-only repair plan. Does not write anything.
 * A candidate is planned when the repaired Frame confirms P-ATTN-02 + allows low_risk_decide and
 * the fresh decision is the active no-attention outcome result (accept/defer/absorbed).
 */
export function planLegacyOutcomeRepair(events: LedgerEvent[], frame: Frame, now: Date = new Date()): { plans: LegacyOutcomePlan[]; candidates: number; skipped: LegacyOutcomeSkip[]; note?: string } {
  const scan = findLegacyOutcomeCandidates(events);
  const skipped = [...scan.skipped];
  if (scan.candidates.length === 0) return { plans: [], candidates: 0, skipped };
  if (!isPolicyEffective(frame, 'P-ATTN-02') || !autonomyAllows(frame, 'low_risk_decide')) {
    for (const c of scan.candidates) skipped.push({ requestId: c.requestId, reason: 'frame-not-ready' });
    return { plans: [], candidates: scan.candidates.length, skipped, note: 'frame does not confirm P-ATTN-02 / autonomy below low_risk_decide; nothing re-decided' };
  }
  const requests = requestMap(events);
  const plans: LegacyOutcomePlan[] = [];
  for (const c of scan.candidates) {
    const request = requests.get(c.requestId);
    if (!request) { skipped.push({ requestId: c.requestId, reason: 'missing-request' }); continue; }
    const decision = decideAllocation({ request, frame, events, judged: c.judged, now, revision: c.previousRevision + 1 });
    const next = decision.allocation;
    if (next.disposition !== 'accept' || !isNoAttention(next) || next.form !== 'defer' || next.visibility !== 'absorbed') {
      skipped.push({ requestId: c.requestId, reason: 'redecision-not-no-attention' });
      continue;
    }
    if (next.autonomy?.capability !== 'low_risk_decide' || next.autonomy?.allowed !== true) {
      skipped.push({ requestId: c.requestId, reason: 'redecision-without-low-risk-autonomy' });
      continue;
    }
    const judgeRef = 'judge:' + c.requestId + ':' + c.judgedAt;
    const distinction = attachDistinction(decision.request, frame, next, 'llm', { judge: c.judged, judgeRef });
    let prepared: PreparedAction | undefined;
    if (autonomyAllows(frame, 'prepare_context')) {
      prepared = prepareRequest(decision.request, next, frame);
      prepared.autonomy = autonomyAudit(frame, 'prepare_context');
    }
    const evs: LedgerEvent[] = [
      { kind: 'allocation', at: next.decidedAt, allocation: next },
      ...decision.escapes.length ? [{ kind: 'escapes' as const, at: next.decidedAt, requestId: c.requestId, hits: decision.escapes }] : [],
      { kind: 'distinction', at: distinction.at, distinction },
      ...prepared ? [{ kind: 'prepared' as const, at: prepared.createdAt, requestId: c.requestId, prepared, frameRef: frameReference(frame) }] : [],
      ...next.policyRef ? [{ kind: 'policy_hit' as const, at: next.decidedAt, policyId: next.policyRef, requestId: c.requestId }] : [],
    ];
    plans.push({
      item: {
        requestId: c.requestId, fromRevision: c.previousRevision, toRevision: next.revision ?? c.previousRevision + 1,
        from: { disposition: 'accept', form: 'now', visibility: 'surfaced', reason: LEGACY_OUTCOME_POLICY_REASON },
        to: { disposition: next.disposition, form: next.form, visibility: next.visibility, reason: next.reason, ...(next.policyRef ? { policyRef: next.policyRef } : {}) },
        judgedAt: c.judgedAt,
      },
      allocation: next,
      events: evs,
    });
  }
  return { plans, candidates: scan.candidates.length, skipped };
}

function backupStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * Apply (or dry-run) the legacy outcome re-decision repair. Append-only: old allocations/distinctions stay in
 * the ledger; each repaired request gets revision+1, a new distinction/prepared/policy_hit, and no new judge
 * call is made (the latest existing judge snapshot is reused). Idempotent: after applying, the same scan finds
 * no candidates. When applying, the ledger is copied to <ledger>.bak-<timestamp> first by default.
 */
export function repairLegacyOutcomeAllocations(ledger: Ledger, frame: Frame, opts: LegacyOutcomeRepairOptions = {}): LegacyOutcomeRepairResult {
  const events = ledger.all();
  const planned = planLegacyOutcomeRepair(events, frame, opts.now ?? new Date());
  const result: LegacyOutcomeRepairResult = {
    applied: false, candidates: planned.candidates, repaired: planned.plans.map(p => p.item), skipped: planned.skipped,
    ...(planned.note ? { note: planned.note } : {}),
  };
  if (opts.apply !== true || planned.plans.length === 0) return result;
  if (opts.backup !== false) {
    const backupPath = ledger.filePath + '.bak-' + (opts.backupStamp ?? backupStamp());
    copyFileSync(ledger.filePath, backupPath);
    result.backupPath = backupPath;
  }
  for (const plan of planned.plans) {
    for (const ev of plan.events) {
      ledger.append(ev);
      if (ev.kind === 'allocation') appendAllocationWithCalibration(ledger, ev.allocation, ev.at);
    }
  }
  result.applied = true;
  return result;
}
