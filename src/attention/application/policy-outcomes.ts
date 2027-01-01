import type { Allocation, LedgerEvent, ResolutionStatus } from '../core/types.js';
import { archivedRequestIds } from '../core/archive.js';
import { terminalStates } from '../core/terminal-state.js';
import { policyHitStats } from './policy.js';

export type PolicyOutcomeState = 'open' | 'delivered' | 'deferred' | 'resolved' | 'ignored' | 'unknown';

/** One policy_hit request, with follow-up ledger outcomes. Read-only audit evidence, not causal proof. */
export interface PolicyHitOutcome {
  policyId: string;
  requestId: string;
  hits: number;
  firstHit: string;
  lastHit: string;
  /** Latest allocation anchor/unit target when the hit request belongs to (or is) an allocation. Outcome fields refer to it. */
  anchorId?: string;
  requestKnown: boolean;
  archived: boolean;
  state: PolicyOutcomeState;
  acted: boolean;
  disposition?: Allocation['disposition'];
  resolutionStatus?: ResolutionStatus;
  receiptOutcome?: string;
}

export interface PolicyOutcomeBucket {
  hits: number;
  requests: number;
  /** Distinct outcome targets (allocation anchors; merged members map to one anchor). */
  outcomeRequests: number;
  lastHit?: string;
  dispositions: Record<string, number>;
  states: Record<string, number>;
  actedRequests: number;
  ignoredRequests: number;
  archivedRequests: number;
  resolutions: Record<string, number>;
  receipts: Record<string, number>;
}

export interface PolicyOutcomeStats {
  policies: Record<string, PolicyOutcomeBucket>;
  requests: PolicyHitOutcome[];
}

const STATE_KEYS: PolicyOutcomeState[] = ['open', 'delivered', 'deferred', 'resolved', 'ignored', 'unknown'];
const DISPOSITION_KEYS = ['accept', 'reject', 'return', 'absorb', 'unknown'];
const RESOLUTION_KEYS = ['none', 'submitted', 'succeeded', 'failed', 'cancelled', 'unavailable', 'timeout', 'returned_to_source'];

function zeroCounts(keys: string[]): Record<string, number> {
  return Object.fromEntries(keys.map(key => [key, 0]));
}

/**
 * Read-only aggregation of policy hits to later request outcomes (terminal state, acted/ignored, archive,
 * latest allocation disposition, latest resolution/receipt). It never writes memory, learning, DC or rules.
 * Counts describe follow-up evidence, not the value or causal effect of a policy.
 */
export function policyOutcomeStats(events: LedgerEvent[]): PolicyOutcomeStats {
  const knownRequests = new Set<string>();
  const acted = new Set<string>();
  for (const e of events) {
    if (e.kind === 'request_received') knownRequests.add(e.request.id);
    else if (e.kind === 'acted') acted.add(e.requestId);
  }
  const terminal = terminalStates(events);
  const archived = archivedRequestIds(events);
  const latestAllocation = new Map<string, Allocation>();
  const latestResolution = new Map<string, Extract<LedgerEvent, { kind: 'resolution' }>['resolution']>();
  const groups = new Map<string, PolicyHitOutcome>();
  for (const e of events) {
    if (e.kind === 'policy_hit') {
      const key = e.policyId + '\u0000' + e.requestId;
      const existing = groups.get(key);
      if (existing) {
        existing.hits += 1;
        existing.lastHit = e.at;
      } else {
        groups.set(key, {
          policyId: e.policyId, requestId: e.requestId, hits: 1, firstHit: e.at, lastHit: e.at,
          requestKnown: false, archived: false, state: 'unknown', acted: false,
        });
      }
    } else if (e.kind === 'allocation') {
      const members = new Set([...e.allocation.requestIds, ...(e.allocation.mergedFrom ?? [])]);
      for (const id of members) {
        const previous = latestAllocation.get(id);
        if (!previous || (e.allocation.revision ?? 0) >= (previous.revision ?? 0)) latestAllocation.set(id, e.allocation);
      }
    } else if (e.kind === 'resolution') {
      latestResolution.set(e.resolution.requestId, e.resolution);
    }
  }
  const hitStats = policyHitStats(events);
  const policies: Record<string, PolicyOutcomeBucket> = {};
  const requests: PolicyHitOutcome[] = [];
  const seenOutcomeTargets = new Map<string, Set<string>>();
  for (const group of groups.values()) {
    const allocation = latestAllocation.get(group.requestId);
    const anchorId = allocation?.requestIds[0];
    // Merged policy hits (e.g. P-ATTN-04 on a folded child) resolve to the allocation anchor/unit.
    // All outcome fields use that same target so disposition/state/actions/receipts cannot describe different requests.
    const targetId = anchorId ?? group.requestId;
    const requestKnown = knownRequests.has(targetId);
    const resolution = latestResolution.get(targetId);
    const row: PolicyHitOutcome = {
      ...group,
      ...(anchorId ? { anchorId } : {}),
      requestKnown,
      archived: archived.has(targetId),
      state: requestKnown ? (terminal.get(targetId) ?? 'open') : 'unknown',
      acted: acted.has(targetId),
      ...(allocation ? { disposition: allocation.disposition } : {}),
      ...(resolution ? {
        resolutionStatus: resolution.status,
        ...(resolution.receipt?.outcome ? { receiptOutcome: resolution.receipt.outcome } : {}),
      } : {}),
    };
    requests.push(row);
    const bucket = policies[group.policyId] ?? (policies[group.policyId] = {
      hits: 0, requests: 0, outcomeRequests: 0, dispositions: zeroCounts(DISPOSITION_KEYS), states: zeroCounts(STATE_KEYS),
      actedRequests: 0, ignoredRequests: 0, archivedRequests: 0,
      resolutions: zeroCounts(RESOLUTION_KEYS), receipts: { none: 0 },
    });
    bucket.hits += row.hits;
    bucket.requests += 1;
    let seen = seenOutcomeTargets.get(group.policyId);
    if (!seen) { seen = new Set(); seenOutcomeTargets.set(group.policyId, seen); }
    if (!seen.has(targetId)) {
      seen.add(targetId);
      bucket.outcomeRequests += 1;
      bucket.states[row.state] = (bucket.states[row.state] ?? 0) + 1;
      const disposition = row.disposition ?? 'unknown';
      bucket.dispositions[disposition] = (bucket.dispositions[disposition] ?? 0) + 1;
      if (row.acted) bucket.actedRequests += 1;
      if (row.state === 'ignored') bucket.ignoredRequests += 1;
      if (row.archived) bucket.archivedRequests += 1;
      const resolutionKey = row.resolutionStatus ?? 'none';
      bucket.resolutions[resolutionKey] = (bucket.resolutions[resolutionKey] ?? 0) + 1;
      const receiptKey = row.receiptOutcome ?? 'none';
      bucket.receipts[receiptKey] = (bucket.receipts[receiptKey] ?? 0) + 1;
    }
  }
  for (const [policyId, bucket] of Object.entries(policies)) {
    if (hitStats[policyId]?.lastHit) bucket.lastHit = hitStats[policyId].lastHit;
  }
  return { policies, requests };
}
