import type { LedgerEvent } from './types.js';

export type TerminalState = 'delivered' | 'deferred' | 'open' | 'resolved' | 'ignored';

/** Single authority for how a request's terminal state is derived from the ledger. */
export function terminalStates(events: LedgerEvent[]): Map<string, TerminalState> {
  const out = new Map<string, TerminalState>();
  for (const e of events) {
    if (isDeliveredEvent(e)) out.set(e.requestId, 'delivered');
    if (e.kind === 'defer') out.set(e.requestId, 'deferred');
    if (e.kind === 'ignore') out.set(e.requestId, 'ignored');
    if (e.kind === 'resurface') out.set(e.requestId, 'open');
    if (e.kind === 'resolution' && e.resolution.status === 'succeeded') out.set(e.resolution.requestId, 'resolved');
  }
  return out;
}

export function isClosedTerminal(state: TerminalState | undefined): boolean {
  return state === 'delivered' || state === 'resolved' || state === 'ignored';
}

export function isDeliveredEvent(e: LedgerEvent): e is Extract<LedgerEvent, { kind: 'acted' | 'delivery' }> {
  return e.kind === 'acted' || (e.kind === 'delivery' && !e.windowArrival);
}
