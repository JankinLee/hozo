import type { Allocation, LedgerEvent, ResolutionStatus } from '../core/types.js';
import { archivedRequestIds } from '../core/archive.js';
import { terminalStates, type TerminalState } from '../core/terminal-state.js';

/** Request lifecycle evidence shared by read-only outcome joins. It is follow-up association, not causal proof. */
export type RequestOutcomeState = TerminalState | 'unknown';

export interface RequestOutcome {
  /** Outcome target: allocation anchor when merged, otherwise the request id. */
  targetId: string;
  anchorId?: string;
  requestKnown: boolean;
  archived: boolean;
  state: RequestOutcomeState;
  acted: boolean;
  disposition?: Allocation['disposition'];
  resolutionStatus?: ResolutionStatus;
  receiptOutcome?: string;
}

export interface RequestOutcomeLookup {
  outcomeFor(requestId: string): RequestOutcome;
}

export const REQUEST_OUTCOME_STATE_KEYS: RequestOutcomeState[] = ['open', 'delivered', 'deferred', 'resolved', 'ignored', 'unknown'];
export const REQUEST_DISPOSITION_KEYS = ['accept', 'reject', 'return', 'absorb', 'unknown'];
export const REQUEST_RESOLUTION_KEYS = ['none', 'submitted', 'succeeded', 'failed', 'cancelled', 'unavailable', 'timeout', 'returned_to_source'];

/**
 * Build a one-pass lookup for merged request outcomes (terminal state, acted/ignored, archive overlay,
 * latest allocation disposition and latest resolution/receipt). Callers count associations; this does
 * not decide intent, truth or policy causal effect.
 */
export function buildRequestOutcomeLookup(events: LedgerEvent[]): RequestOutcomeLookup {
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
  for (const e of events) {
    if (e.kind === 'allocation') {
      const members = new Set([...e.allocation.requestIds, ...(e.allocation.mergedFrom ?? [])]);
      for (const id of members) {
        const previous = latestAllocation.get(id);
        if (!previous || (e.allocation.revision ?? 0) >= (previous.revision ?? 0)) latestAllocation.set(id, e.allocation);
      }
    } else if (e.kind === 'resolution') {
      latestResolution.set(e.resolution.requestId, e.resolution);
    }
  }
  const outcomeFor = (requestId: string): RequestOutcome => {
    const allocation = latestAllocation.get(requestId);
    const anchorId = allocation?.requestIds[0];
    const targetId = anchorId ?? requestId;
    const resolution = latestResolution.get(targetId);
    const requestKnown = knownRequests.has(targetId);
    return {
      targetId,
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
  };
  return { outcomeFor };
}
