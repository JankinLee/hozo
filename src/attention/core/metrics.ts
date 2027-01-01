import type { Allocation, LedgerEvent } from './types.js';
import { resolveDistinction } from './distinction.js';
import { terminalStates, isClosedTerminal } from './terminal-state.js';
import { isDeliverableAccept } from './allocation-semantics.js';
import { activeLedgerEvents } from './archive.js';

export interface AttentionMetrics {
  allocations: number;
  prepared: number;
  delivered: number;
  deferred: number;
  pending: number;
  edited: number;
  surfaced: number;
  unacted: number;
  medianReentryMinutes: number | null;
}

/** Human delivery units shared by metrics and the self-use tracker: acted events plus delivery without windowArrival unless already acted. */
export function humanDeliveryEvents(input: LedgerEvent[]): Array<Extract<LedgerEvent, { kind: 'acted' | 'delivery' }>> {
  const events = activeLedgerEvents(input);
  const actedEvents = events.filter((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted');
  const actedIds = new Set(actedEvents.map(e => e.requestId));
  const legacyDeliveries = events.filter((e): e is Extract<LedgerEvent, { kind: 'delivery' }> => e.kind === 'delivery' && !e.windowArrival && !actedIds.has(e.requestId));
  return [...actedEvents, ...legacyDeliveries];
}

export function summarize(input: LedgerEvent[]): AttentionMetrics {
  const events = activeLedgerEvents(input);
  const allocationByRequest = new Map<string, Allocation>();
  for (const e of events) {
    if (e.kind !== 'allocation') continue;
    const id = e.allocation.requestIds[0];
    const previous = allocationByRequest.get(id);
    if (!previous || (e.allocation.revision ?? 0) >= (previous.revision ?? 0)) allocationByRequest.set(id, e.allocation);
  }

  const allocations = [...allocationByRequest.values()];
  const prepared = events.filter(e => e.kind === 'prepared');
  const deliveries = events.filter(e => e.kind === 'delivery');
  const humanDeliveries = humanDeliveryEvents(events);
  const defers = events.filter(e => e.kind === 'defer');
  const terminal = terminalStates(events);

  const distinctionsById = new Map<string, any>();
  for (const e of events) if (e.kind === 'distinction') distinctionsById.set(e.distinction.id, e.distinction);
  const pending = allocations.filter(a => {
    const state = terminal.get(a.requestIds[0]);
    if (!isDeliverableAccept(a)) return false;
    if (isClosedTerminal(state) || state === 'deferred') return false;
    if (a.form === 'defer' && state !== 'open') return false;
    if (!resolveDistinction(a, a.requestIds[0], distinctionsById).ok) return false;
    return true;
  }).length;

  const surfacedAt = new Map<string, number>();
  for (const e of events) {
    if (e.kind !== 'surfaced') continue;
    if (!surfacedAt.has(e.requestId)) surfacedAt.set(e.requestId, Date.parse(e.at));
  }
  const unacted = [...surfacedAt.keys()].filter(id => {
    const state = terminal.get(id);
    return !isClosedTerminal(state) && state !== 'deferred';
  }).length;

  const durations: number[] = [];
  for (const d of humanDeliveries) {
    const start = surfacedAt.get(d.requestId);
    if (start === undefined) continue;
    const minutes = (Date.parse(d.at) - start) / 60000;
    if (minutes >= 0) durations.push(minutes);
  }
  durations.sort((a, b) => a - b);
  const median = durations.length > 0 ? durations[Math.floor(durations.length / 2)] : null;

  return {
    allocations: allocations.length,
    prepared: new Set(prepared.map(e => e.requestId)).size,
    delivered: deliveries.length,
    deferred: defers.length,
    pending,
    edited: humanDeliveries.filter(d => d.edited === true).length,
    surfaced: surfacedAt.size,
    unacted,
    medianReentryMinutes: median,
  };
}
