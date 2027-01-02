import type { Allocation, LedgerEvent, ResolutionStatus } from '../core/types.js';
import { policyHitStats } from './policy.js';
import { buildRequestOutcomeLookup, REQUEST_DISPOSITION_KEYS, REQUEST_OUTCOME_STATE_KEYS, REQUEST_RESOLUTION_KEYS, type RequestOutcomeState } from './request-outcome.js';

export type PolicyOutcomeState = RequestOutcomeState;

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

function zeroCounts(keys: string[]): Record<string, number> {
  return Object.fromEntries(keys.map(key => [key, 0]));
}

/**
 * Read-only aggregation of policy hits to later request outcomes (terminal state, acted/ignored, archive,
 * latest allocation disposition, latest resolution/receipt). It never writes memory, learning, DC or rules.
 * Counts describe follow-up evidence, not the value or causal effect of a policy.
 */
export function policyOutcomeStats(events: LedgerEvent[]): PolicyOutcomeStats {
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
    }
  }
  const hitStats = policyHitStats(events);
  const outcomeLookup = buildRequestOutcomeLookup(events);
  const policies: Record<string, PolicyOutcomeBucket> = {};
  const requests: PolicyHitOutcome[] = [];
  const seenOutcomeTargets = new Map<string, Set<string>>();
  for (const group of groups.values()) {
    // Merged policy hits (e.g. P-ATTN-04 on a folded child) resolve to the allocation anchor/unit.
    // The shared lookup keeps state/disposition/action/receipt fields on that same target.
    const outcome = outcomeLookup.outcomeFor(group.requestId);
    const targetId = outcome.targetId;
    const row: PolicyHitOutcome = {
      ...group,
      ...(outcome.anchorId ? { anchorId: outcome.anchorId } : {}),
      requestKnown: outcome.requestKnown,
      archived: outcome.archived,
      state: outcome.state,
      acted: outcome.acted,
      ...(outcome.disposition ? { disposition: outcome.disposition } : {}),
      ...(outcome.resolutionStatus ? {
        resolutionStatus: outcome.resolutionStatus,
        ...(outcome.receiptOutcome ? { receiptOutcome: outcome.receiptOutcome } : {}),
      } : {}),
    };
    requests.push(row);
    const bucket = policies[group.policyId] ?? (policies[group.policyId] = {
      hits: 0, requests: 0, outcomeRequests: 0, dispositions: zeroCounts(REQUEST_DISPOSITION_KEYS), states: zeroCounts(REQUEST_OUTCOME_STATE_KEYS),
      actedRequests: 0, ignoredRequests: 0, archivedRequests: 0,
      resolutions: zeroCounts(REQUEST_RESOLUTION_KEYS), receipts: { none: 0 },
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
