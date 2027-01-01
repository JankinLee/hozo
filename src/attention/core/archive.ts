/**
 * Archive is a lifecycle overlay on the append-only ledger, never an allocation, window, disposition or bucket.
 * New writes use kind 'archive'; legacy held_archive events stay readable and count as archived too.
 */
import type { Allocation, AttentionRequest, ArchiveEvent, LedgerEvent } from './types.js';

export interface SessionKey { source: string; sessionId: string }

/** Placeholder ids that must never be treated as a real source session. */
const PLACEHOLDER_SESSION_IDS = new Set([
  '', 'unknown', '<unknown>', '(unknown)', 'null', 'undefined', 'n/a', 'na', 'none', 'nil', '-', '--', '?', 'placeholder',
]);

/** A usable source session comes only from the latest request's source + sourceRef.sessionId. */
export function usableSessionKey(request: AttentionRequest | null | undefined): SessionKey | undefined {
  if (!request) return undefined;
  const source = typeof request.source === 'string' ? request.source.trim() : '';
  const ref = request.sourceRef;
  let raw = ref && typeof ref.sessionId === 'string' ? ref.sessionId.trim() : '';
  if (!raw && source === 'dsh') {
    // Older DSH tool_call/turn_end snapshots carry the stable session only in the id (normalizer now also writes sourceRef).
    const m = /^dsh:(.+):(?:tool|turn_end):/.exec(request.id);
    if (m) raw = m[1].trim();
  }
  if (!raw && source === 'codex') {
    // Legacy Codex snapshots carry the session in id `codex:<session>:<turn>:complete|aborted`.
    const m = /^codex:(.+):[^:]+:(?:complete|aborted)$/.exec(request.id);
    if (m) raw = m[1].trim();
  }
  if (!raw && source === 'claude') {
    // Legacy Claude transcript snapshots carry the session in id `claude:<session>:<uuid>[:approval]`.
    const m = /^claude:([^:]+):[^:]+(?::approval)?$/.exec(request.id);
    if (m) raw = m[1].trim();
  }
  if (!source || !raw) return undefined;
  if (PLACEHOLDER_SESSION_IDS.has(raw.toLowerCase())) return undefined;
  return { source, sessionId: raw };
}

export function sameSessionKey(a: SessionKey | undefined, b: SessionKey | undefined): boolean {
  return !!a && !!b && a.source === b.source && a.sessionId === b.sessionId;
}

/** Latest request snapshot per id (request_received may be amended after a merge). */
export function requestSnapshots(events: LedgerEvent[]): Map<string, AttentionRequest> {
  const out = new Map<string, AttentionRequest>();
  for (const e of events) if (e.kind === 'request_received') out.set(e.request.id, e.request);
  return out;
}

/**
 * Original request receipt events only: a same-id `request_received` appended after a merge event
 * into that id is an amended snapshot (the active view for read models), never a new receipt.
 * Raw ledger history and snapshots stay untouched; legacy repeated receipts without a merge stay
 * as-is so event-row audit counts keep their existing meaning.
 */
export function originalRequestReceipts(events: LedgerEvent[]): Array<Extract<LedgerEvent, { kind: 'request_received' }>> {
  const seenIds = new Set<string>();
  const mergedInto = new Set<string>();
  const out: Array<Extract<LedgerEvent, { kind: 'request_received' }>> = [];
  for (const e of events) {
    if (e.kind === 'merge') { mergedInto.add(e.into); continue; }
    if (e.kind !== 'request_received') continue;
    const id = e.request.id;
    if (seenIds.has(id) && mergedInto.has(id)) continue;
    seenIds.add(id);
    out.push(e);
  }
  return out;
}

/** First original receipt per request id (distinct received requests; amendments and duplicate rows do not add). */
export function distinctRequestReceipts(events: LedgerEvent[]): Array<Extract<LedgerEvent, { kind: 'request_received' }>> {
  const seen = new Set<string>();
  const out: Array<Extract<LedgerEvent, { kind: 'request_received' }>> = [];
  for (const e of originalRequestReceipts(events)) {
    if (seen.has(e.request.id)) continue;
    seen.add(e.request.id);
    out.push(e);
  }
  return out;
}

/** All ids archived by either the new archive event or legacy held_archive. */
export function archivedRequestIds(events: LedgerEvent[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    if (e.kind === 'held_archive') out.add(e.requestId);
    else if (e.kind === 'archive') for (const id of e.requestIds) out.add(id);
  }
  return out;
}

/** Lifecycle view used for user-facing counts/reports: events of archived requests are excluded; archive events/audit stay in the raw ledger. */
export function activeLedgerEvents(events: LedgerEvent[]): LedgerEvent[] {
  const archived = archivedRequestIds(events);
  if (archived.size === 0) return events;
  return events.filter(e => {
    if (e.kind === 'request_received') return !archived.has(e.request.id);
    if (e.kind === 'allocation') {
      const members = unitMembers(e.allocation);
      return !(members.length > 0 && members.every(id => archived.has(id)));
    }
    if (e.kind === 'merge') return e.requestIds.some(id => !archived.has(id));
    if (e.kind === 'distinction') return !archived.has(e.distinction.requestId);
    if (e.kind === 'resolution') return !archived.has(e.resolution.requestId);
    if (e.kind === 'dsh_reply') return !archived.has(e.reply.itemId);
    if (e.kind === 'claude_reply') return !archived.has(e.reply.itemId);
    if (e.kind === 'codex_reply') return !archived.has(e.reply.itemId);
    if (e.kind === 'action_proposed') return !(e.proposal && archived.has((e.proposal as { requestId?: string }).requestId ?? ''));
    if ('requestId' in e && typeof (e as { requestId?: unknown }).requestId === 'string') return !archived.has((e as { requestId: string }).requestId);
    return true;
  });
}

/** Latest archive event touching each request (first archive wins for time; latest record returned). */
export function latestArchiveByRequest(events: LedgerEvent[]): Map<string, ArchiveEvent> {
  const out = new Map<string, ArchiveEvent>();
  for (const e of events) {
    if (e.kind !== 'archive') continue;
    for (const id of e.requestIds) if (!out.has(id)) out.set(id, e);
  }
  return out;
}

export function archiveEventForRequest(events: LedgerEvent[], requestId: string): ArchiveEvent | undefined {
  for (const e of events) {
    if (e.kind === 'archive' && e.requestIds.includes(requestId)) return e;
  }
  return undefined;
}

export function unitMembers(allocation: Allocation | null | undefined): string[] {
  if (!allocation) return [];
  return [...new Set([...(allocation.requestIds ?? []), ...(allocation.mergedFrom ?? [])].filter(Boolean))];
}

/** Latest allocation revision touching a request id (anchor or merged alias). */
export function latestAllocationForRequest(events: LedgerEvent[], requestId: string): Allocation | undefined {
  let best: Allocation | undefined;
  for (const e of events) {
    if (e.kind !== 'allocation') continue;
    if (!e.allocation.requestIds.includes(requestId) && !(e.allocation.mergedFrom ?? []).includes(requestId)) continue;
    if (!best || (e.allocation.revision ?? 0) >= (best.revision ?? 0)) best = e.allocation;
  }
  return best;
}

/** True when every member of the request's allocation unit is archived (or the unallocated id itself is archived). */
export function isArchivedUnit(events: LedgerEvent[], requestId: string, archived: Set<string> = archivedRequestIds(events)): boolean {
  const members = unitMembers(latestAllocationForRequest(events, requestId));
  if (members.length === 0) return archived.has(requestId);
  return members.every(id => archived.has(id));
}

/** Human-readable session scope key for diagnostics and tests. */
export function sessionKeyText(key: SessionKey): string {
  return key.source + ':' + key.sessionId;
}
