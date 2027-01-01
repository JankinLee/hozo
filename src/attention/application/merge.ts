import type { Allocation, AttentionRequest, Frame, LedgerEvent } from '../core/types.js';
import { terminalStates } from '../core/terminal-state.js';
import { isDeliverableAccept, isNoAttention, isNoAttentionOutcome, isTerminalDisposition } from '../core/allocation-semantics.js';
import { archivedRequestIds, sameSessionKey, usableSessionKey } from '../core/archive.js';

export function dedupeKey(request: AttentionRequest): string {
  return request.source + '|' + request.summary.trim().toLowerCase();
}

export interface Duplicate {
  requestId: string;
  allocationRequestIds: string[];
}

export function findDuplicate(request: AttentionRequest, events: LedgerEvent[]): Duplicate | null {
  const key = dedupeKey(request);
  const terminals = terminalStates(events);
  const archived = archivedRequestIds(events);
  if (archived.has(request.id)) return null;
  for (const e of events) {
    if (e.kind !== 'request_received') continue;
    if (e.request.id === request.id) continue;
    if (archived.has(e.request.id)) continue; // archived requests are never merge targets
    if (e.request.noMerge === true) continue; // source-action requests are never merge targets
    if (dedupeKey(e.request) !== key) continue;
    const newKey = usableSessionKey(request), targetKey = usableSessionKey(e.request);
    if ((newKey || targetKey) && !sameSessionKey(newKey, targetKey)) continue; // never merge across source sessions
    const allocation = events.find(
      (x): x is Extract<LedgerEvent, { kind: 'allocation' }> =>
        x.kind === 'allocation' && x.allocation.requestIds.includes(e.request.id),
    );
    if (allocation) {
      // A closed/terminal anchor (ignored, acted, resolved, delivered, deferred) must never absorb a
      // new arrival just because its summary matches. The new request is ingested on its own.
      const anchorId = allocation.allocation.requestIds[0] ?? e.request.id;
      if (archived.has(anchorId)) continue;
      const state = terminals.get(anchorId) ?? terminals.get(e.request.id);
      if (state !== undefined && state !== 'open') continue;
      return { requestId: e.request.id, allocationRequestIds: allocation.allocation.requestIds };
    }
  }
  return null;
}

/**
 * DSH turn_end burst coalescing (owner feedback #3/#6, 2026-12-17).
 *
 * DSH emits one `turn_end` per assistant turn, so one concentrated ask can arrive as several
 * `outcome` turn_end events from the same session within minutes. The real ledger shows
 * fa4e740c-... turn_end:1/2/3 at 10:48:34Z, 10:50:23Z and 10:50:48Z: gaps of 1m49s and 26s,
 * 2m15s end to end. Those are one evolving result, not three independent requests.
 *
 * Cutoffs (deliberately conservative; no Frame/ledger data is rewritten):
 * - DSH_BURST_WINDOW_MS = 5 min, measured from the FIRST (anchor) turn's receipt. The observed
 *   burst spans 2m15s; the next same-session pair in that ledger (24f658d4 turn_end:1→2) came
 *   17m44s after its first turn. 5 min reproduces the observed split with a wide margin.
 * - Only `dsh:<session>:turn_end:*` requests with class=outcome, kind=status, provenance=agent_output
 *   and noMerge !== true are eligible. Approvals, questions and tool_call requests are never
 *   folded (and break the chain when they are the latest request from the session).
 * - Consecutive: the most recent request already recorded from that DSH session must itself be an
 *   eligible outcome turn_end. A blocked/error turn_end or another session in between breaks it.
 * - The chain must be pure: every request id in the anchor allocation must be an eligible outcome
 *   turn_end of the same session. Anything else folded there by the generic merge → skip.
 * - Only acceptable outcomes merge: reject/return/outOfScope anchors (never, outOfScope, return) are not
 *   extended, and an incoming summary matching frame.never/outOfScope is not folded either — boundary
 *   content and new content are re-evaluated as their own request instead of being swallowed.
 * - A missing session_id (normalizeDshEvent's 'unknown' fallback) never coalesces: 'unknown' is not a session.
 * - A user touch (ignore/acted/defer/resolution/regret/...) retires the chain; a later turn
 *   starts a fresh request instead of vanishing into an item the user already closed.
 *   Presentation alone (window-arrival delivery / surfaced) does NOT retire the chain.
 * - The generic same-summary P-ATTN-04 merge in ingest.ts is evaluated separately after this burst path;
 *   it now skips terminal/closed anchors (ignored, acted, delivered, deferred, resolved).
 */
export const DSH_BURST_WINDOW_MS = 5 * 60_000;
/** Suffix appended to Allocation.reason when a turn_end is folded into the anchor allocation. */
export const DSH_BURST_REASON = 'DSH burst coalesce';

/** True when an allocation covers more than its anchor or carries merged member ids. */
export function hasMergedMetadata(allocation: Allocation): boolean {
  return allocation.requestIds.length > 1 || (allocation.mergedFrom?.length ?? 0) > 0;
}

/** Keep merged ids and merge reason suffixes when a judgment is re-applied onto an extended allocation. */
export function carryMergedAllocation(base: Allocation, current: Allocation): Allocation {
  const mergeParts = String(current.reason ?? '').split(' | ').map(s => s.trim())
    .filter(part => part === DSH_BURST_REASON || part === 'N:1 merge');
  let reason = String(base.reason ?? '');
  for (const part of mergeParts) if (!reason.split(' | ').includes(part)) reason = reason ? reason + ' | ' + part : part;
  return {
    ...base,
    requestIds: [...new Set([...current.requestIds, ...base.requestIds])],
    mergedFrom: [...new Set([...(current.mergedFrom ?? []), ...(base.mergedFrom ?? [])])],
    reason,
  };
}

export interface DshTurnEndIdentity { sessionId: string; turn: string }

export function parseDshTurnEndId(id: string): DshTurnEndIdentity | null {
  const m = /^dsh:(.+):turn_end:([^:]+)$/.exec(id);
  if (!m) return null;
  return { sessionId: m[1], turn: m[2] };
}

/** Session of any DSH request: turn_end/tool_call from the id, approval/question from sourceRef. */
function dshSessionOf(request: AttentionRequest): string | undefined {
  if (request.source !== 'dsh') return undefined;
  const fromId = parseDshTurnEndId(request.id)?.sessionId;
  const fromRef = request.sourceRef && typeof request.sourceRef.sessionId === 'string' ? request.sourceRef.sessionId : undefined;
  const m = /^dsh:(.+):(?:tool|approval|question):/.exec(request.id);
  const session = fromId ?? fromRef ?? m?.[1];
  // `unknown` is normalizeDshEvent's fallback when session_id is missing: never treat it as a session.
  return session && session !== 'unknown' ? session : undefined;
}

export function isDshOutcomeTurnEnd(request: AttentionRequest): boolean {
  return request.source === 'dsh'
    && request.noMerge !== true
    && request.class === 'outcome'
    && request.kind === 'status'
    && request.provenance === 'agent_output'
    && parseDshTurnEndId(request.id) !== null;
}

const DSH_BURST_USER_TOUCH_KINDS: ReadonlySet<string> = new Set(['acted', 'defer', 'resurface', 'unpull', 'ignore', 'regret', 'resolution', 'action']);

export interface DshBurstMatch {
  /** allocation.requestIds[0] — the one surviving visible request id. */
  anchorId: string;
  sessionId: string;
  /** every request id already folded into the anchor allocation, in order. */
  requestIds: string[];
  /** latest request_received snapshot for the anchor (current summary + evidenceRefs). */
  anchorRequest: AttentionRequest;
  /** first receipt of the anchor; the window is measured from here. */
  anchorAt: string;
}

export interface FindDshBurstOptions { windowMs?: number; frame?: Frame }

/**
 * A burst may only extend an anchor whose outcome was acceptable. never (reject), outOfScope and
 * return anchors must not swallow new content under a different summary/disposition; the incoming
 * turn is then re-evaluated as its own request.
 */
export function isDshBurstAnchorAcceptable(allocation: Allocation, anchorRequest: AttentionRequest, frame?: Frame): boolean {
  const parts = String(allocation.reason ?? '').split(' | ').map(s => s.trim());
  if (isTerminalDisposition(allocation)) return false;
  if (parts.includes('matches outOfScope') || parts.some(p => p.startsWith('matches never'))) return false;
  // Only low-risk outcome no-attention records may remain burst anchors; self_heal/outOfScope
  // no-attention must not swallow a new request under a different summary.
  if (isNoAttention(allocation)) return isNoAttentionOutcome(allocation);
  if (!isDeliverableAccept(allocation)) return false;
  if (frame) {
    const text = String(anchorRequest.summary ?? '').toLowerCase();
    const hit = (list: string[]): boolean => list.some(v => v.length > 0 && text.includes(v.toLowerCase()));
    if (hit(frame.never) || hit(frame.outOfScope)) return false;
  }
  return true;
}

/**
 * Detect whether `request` continues a same-session DSH outcome turn_end burst that can be folded
 * into its anchor allocation. Returns null when anything is uncertain (fail: ingest as its own
 * request). This is a pure ledger read: callers still gate on the confirmed P-ATTN-04 merge policy.
 */
export function findDshBurst(request: AttentionRequest, events: LedgerEvent[], opts: FindDshBurstOptions = {}): DshBurstMatch | null {
  const windowMs = opts.windowMs ?? DSH_BURST_WINDOW_MS;
  if (!isDshOutcomeTurnEnd(request)) return null;
  const identity = parseDshTurnEndId(request.id);
  if (!identity) return null;
  if (!identity.sessionId || identity.sessionId === 'unknown') return null; // missing session_id never coalesces
  const archived = archivedRequestIds(events);
  if (archived.has(request.id)) return null;
  if (opts.frame) {
    // A new turn that itself matches never/outOfScope must get its own boundary decision, not be
    // folded under an earlier acceptable anchor's disposition.
    const text = String(request.summary ?? '').toLowerCase();
    const hit = (list: string[]): boolean => list.some(v => v.length > 0 && text.includes(v.toLowerCase()));
    if (hit(opts.frame.never) || hit(opts.frame.outOfScope)) return null;
  }
  const at = Date.parse(request.receivedAt ?? '');
  if (!Number.isFinite(at)) return null;

  // Consecutive: the latest request recorded from this DSH session must itself be an eligible
  // outcome turn_end. Approval/question/tool_call/blocked/error in between breaks the burst.
  let latest: AttentionRequest | undefined;
  for (const e of events) {
    if (e.kind === 'request_received' && dshSessionOf(e.request) === identity.sessionId && !archived.has(e.request.id)) latest = e.request;
  }
  if (!latest || latest.id === request.id || !isDshOutcomeTurnEnd(latest)) return null;
  const latestAt = Date.parse(latest.receivedAt ?? '');
  if (!Number.isFinite(latestAt) || latestAt > at) return null;

  const latestAllocation = [...events].reverse().find(
    (e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(latest!.id),
  );
  if (!latestAllocation) return null;
  const requestIds = [...new Set(latestAllocation.allocation.requestIds)];
  const anchorId = requestIds[0];
  if (!anchorId || archived.has(anchorId)) return null;
  if (parseDshTurnEndId(anchorId)?.sessionId !== identity.sessionId) return null;

  // Anchor snapshot: first receipt = window start; last request_received = current summary view.
  let anchorAtText = '';
  let anchorRequest: AttentionRequest | undefined;
  for (const e of events) {
    if (e.kind !== 'request_received' || e.request.id !== anchorId) continue;
    if (!anchorAtText) anchorAtText = e.at || e.request.receivedAt || '';
    anchorRequest = e.request;
  }
  if (!anchorRequest) return null;
  const anchorMs = Date.parse(anchorAtText);
  if (!Number.isFinite(anchorMs)) return null;
  if (at < anchorMs || at - anchorMs > windowMs) return null;
  if (!isDshBurstAnchorAcceptable(latestAllocation.allocation, anchorRequest, opts.frame)) return null;

  // The chain must be pure: every folded id is this session's eligible outcome turn_end.
  const requestsById = new Map<string, AttentionRequest>();
  for (const e of events) if (e.kind === 'request_received') requestsById.set(e.request.id, e.request);
  for (const id of requestIds) {
    const member = requestsById.get(id);
    if (!member || !isDshOutcomeTurnEnd(member)) return null;
    if (parseDshTurnEndId(member.id)?.sessionId !== identity.sessionId) return null;
  }

  // A user touch retires the chain; presentation alone (delivery/surfaced) does not.
  for (const e of events) {
    if ('requestId' in e && typeof e.requestId === 'string' && requestIds.includes(e.requestId) && DSH_BURST_USER_TOUCH_KINDS.has(e.kind)) return null;
  }
  const terminals = terminalStates(events);
  for (const id of requestIds) {
    const state = terminals.get(id);
    if (state && state !== 'open') return null;
  }

  return { anchorId, sessionId: identity.sessionId, requestIds, anchorRequest, anchorAt: new Date(anchorMs).toISOString() };
}
