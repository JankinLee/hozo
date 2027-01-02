import type { Allocation, LedgerEvent, ResolutionStatus } from '../core/types.js';
import { DOZING_CAT_LIBRARY } from './dozing-cat-library.js';
import { buildRequestOutcomeLookup, REQUEST_DISPOSITION_KEYS, REQUEST_OUTCOME_STATE_KEYS, REQUEST_RESOLUTION_KEYS, type RequestOutcomeState } from './request-outcome.js';

export type DozingCatUsageState = RequestOutcomeState;

/** One card offered to Prepare for one request, with later ledger outcome evidence. Association only. */
export interface DozingCatReferenceRow {
  cardId: string;
  cardKnown: boolean;
  requestId: string;
  /** Prepared events that offered this card for the request (deduplicated within one prepared event). */
  references: number;
  firstReferenced: string;
  lastReferenced: string;
  /** Allocation anchor when the request was merged. */
  anchorId?: string;
  requestKnown: boolean;
  archived: boolean;
  state: DozingCatUsageState;
  acted: boolean;
  disposition?: Allocation['disposition'];
  resolutionStatus?: ResolutionStatus;
  receiptOutcome?: string;
}

export interface DozingCatUsageBucket {
  /** Prepared events offering the card (not proof the model used it). */
  references: number;
  /** Distinct request ids whose preparation offered the card. */
  requests: number;
  /** Distinct outcome targets (merged request units resolve to one allocation anchor). */
  outcomeRequests: number;
  lastReferenced?: string;
  dispositions: Record<string, number>;
  states: Record<string, number>;
  actedRequests: number;
  ignoredRequests: number;
  archivedRequests: number;
  resolutions: Record<string, number>;
  receipts: Record<string, number>;
}

export interface DozingCatUsageStats {
  cards: Record<string, DozingCatUsageBucket>;
  references: DozingCatReferenceRow[];
}

function zeroCounts(keys: string[]): Record<string, number> {
  return Object.fromEntries(keys.map(key => [key, 0]));
}

function emptyBucket(): DozingCatUsageBucket {
  return {
    references: 0,
    requests: 0,
    outcomeRequests: 0,
    dispositions: zeroCounts(REQUEST_DISPOSITION_KEYS),
    states: zeroCounts(REQUEST_OUTCOME_STATE_KEYS),
    actedRequests: 0,
    ignoredRequests: 0,
    archivedRequests: 0,
    resolutions: zeroCounts(REQUEST_RESOLUTION_KEYS),
    receipts: { none: 0 },
  };
}

/**
 * Read-only card-level join: Dozing-cat references offered to Prepare -> later request outcomes
 * (terminal state, acted/ignored, archive overlay, latest allocation disposition, latest resolution/receipt).
 * References are context offers, not adoption or causal effect; counts are usage evidence for review only.
 * The ledger, library, memory, Frame and Dozing-cat wiki are never modified.
 */
export function dozingCatUsageStats(
  events: LedgerEvent[],
  knownCardIds: string[] = DOZING_CAT_LIBRARY.cards.map(card => card.id),
): DozingCatUsageStats {
  const known = new Set(knownCardIds);
  const cards: Record<string, DozingCatUsageBucket> = {};
  for (const id of known) cards[id] = emptyBucket();
  const outcomeLookup = buildRequestOutcomeLookup(events);
  const rows = new Map<string, DozingCatReferenceRow>();
  const seenTargets = new Map<string, Set<string>>();
  for (const e of events) {
    if (e.kind !== 'prepared') continue;
    const rawReferences = Array.isArray(e.prepared.references) ? e.prepared.references : [];
    const uniqueReferences = new Set(rawReferences.filter((ref): ref is string => typeof ref === 'string' && ref.length > 0));
    for (const cardId of uniqueReferences) {
      const bucket = cards[cardId] ?? (cards[cardId] = emptyBucket());
      bucket.references += 1;
      bucket.lastReferenced = e.at;
      const key = cardId + '\u0000' + e.requestId;
      const existing = rows.get(key);
      if (existing) {
        existing.references += 1;
        existing.lastReferenced = e.at;
        continue;
      }
      const outcome = outcomeLookup.outcomeFor(e.requestId);
      const row: DozingCatReferenceRow = {
        cardId,
        cardKnown: known.has(cardId),
        requestId: e.requestId,
        references: 1,
        firstReferenced: e.at,
        lastReferenced: e.at,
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
      rows.set(key, row);
      bucket.requests += 1;
      let seen = seenTargets.get(cardId);
      if (!seen) { seen = new Set(); seenTargets.set(cardId, seen); }
      if (seen.has(outcome.targetId)) continue;
      seen.add(outcome.targetId);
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
  return { cards, references: [...rows.values()] };
}
