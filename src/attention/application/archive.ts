import { createHash, randomUUID } from 'node:crypto';
import type { DshApprovalBroker } from '../adapters/approval-bridge.js';
import type { Allocation, ArchiveEvent, ArchiveReason, ArchiveScope, AttentionRequest, LedgerEvent, ResolutionRecord } from '../core/types.js';
import { archivedRequestIds, latestAllocationForRequest, requestSnapshots, unitMembers, usableSessionKey, sameSessionKey, type SessionKey } from '../core/archive.js';
import { isNoAttention } from '../core/allocation-semantics.js';
import { isAttnUnavailableReason } from '../core/model-readiness.js';
import { isCodexTerminalResolution } from '../core/codex-approval-outcomes.js';
import type { Ledger } from '../infrastructure/ledger.js';
import { heldState } from './held.js';

export type ArchiveBlockerKind = 'pending_approval' | 'awaiting_source_ack' | 'merged_unit_split';
export interface ArchiveBlocker { requestId: string; kind: ArchiveBlockerKind; }
export interface ArchivePreview {
  ok: true;
  requestId: string;
  scope: ArchiveScope;
  source?: string;
  sessionId?: string;
  count: number;
  requestIds: string[];
  selectionHash: string;
  alreadyArchived: boolean;
  blockers: ArchiveBlocker[];
}
export type ArchivePreviewResult = ArchivePreview | { ok: false; code: 'archive_request_not_found' | 'archive_readonly_held' };
export type ArchiveConfirmResult =
  | { ok: true; archived: true; idempotent?: boolean; count: number; requestIds: string[]; scope: ArchiveScope; archiveId?: string }
  | { ok: false; status: 409; code: 'archive_blocked'; blockers: ArchiveBlocker[]; selectionHash: string }
  | { ok: false; status: 409; code: 'archive_selection_changed'; selectionHash: string }
  | { ok: false; status: 409; code: 'archive_readonly_held' }
  | { ok: false; status: 404; code: 'archive_request_not_found' };

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Latest resolution record per request; unresolved source decisions are archive blockers. */
export function latestResolutions(events: LedgerEvent[]): Map<string, ResolutionRecord> {
  const out = new Map<string, ResolutionRecord>();
  for (const e of events) if (e.kind === 'resolution') out.set(e.resolution.requestId, e.resolution);
  return out;
}

/** Source blocking approvals/questions (DSH approval/question, Claude PermissionRequest); AgentOS stays source-side. */
export function isSourceDecisionRequest(request: AttentionRequest | null | undefined): boolean {
  if (!request) return false;
  if (request.source === 'agentos') return false;
  const ref = request.sourceRef ?? {};
  if (request.id.startsWith('dsh:approval:') || request.id.startsWith('dsh:question:')) return true;
  if (typeof ref.approvalRequestId === 'string' || typeof ref.questionRequestId === 'string') return true;
  if (ref.hookEventName === 'PermissionRequest') return true;
  if (request.id.startsWith('claude-hook:') && request.id.includes(':PermissionRequest:')) return true;
  if (request.id.startsWith('claude-question:')) return true;
  if (ref.hookEventName === 'PreToolUse' && ref.toolName === 'AskUserQuestion') return true;
  return false;
}

function livePendingIds(broker: DshApprovalBroker | undefined): Set<string> {
  try { return new Set(broker?.pendingIds?.() ?? []); } catch { return new Set(); }
}

function pendingBlockers(events: LedgerEvent[], selected: string[], snapshots: Map<string, AttentionRequest>, broker?: DshApprovalBroker): ArchiveBlocker[] {
  const out: ArchiveBlocker[] = [];
  const live = livePendingIds(broker);
  const resolutions = latestResolutions(events);
  for (const id of selected) {
    if (live.has(id) || (broker?.has ? broker.has(id) : false)) { out.push({ requestId: id, kind: 'pending_approval' }); continue; }
    if (!isSourceDecisionRequest(snapshots.get(id))) continue;
    const r = resolutions.get(id);
    // A terminal Codex approval outcome (item outcome, source-cleared, non-submitted or unconfirmed)
    // is resolved from Hozo's side even when the status is failed/timeout instead of succeeded.
    if (r && isCodexTerminalResolution(r)) continue;
    if (!r) out.push({ requestId: id, kind: 'pending_approval' });
    else if (r.status === 'submitted') out.push({ requestId: id, kind: 'awaiting_source_ack' });
    else if (r.status === 'failed') out.push({ requestId: id, kind: 'pending_approval' });
    else if (r.status === 'succeeded') {
      // A succeeded source decision is terminal only with an actual source receipt.
      if (!(r.receipt && typeof r.receipt.outcome === 'string' && r.receipt.outcome)) out.push({ requestId: id, kind: 'awaiting_source_ack' });
    } else if (r.status === 'timeout' || r.status === 'cancelled' || r.status === 'unavailable') {
      // Source-side timeout/cancel/unavailable without a Hozo decision is terminal; a decided request
      // whose ack/delivery timed out or was cancelled is still unresolved and blocks archive — except
      // the explicit restart-recovery marker: a previous daemon process submitted a decision whose
      // acknowledgement this process can never observe, so it is terminal/unconfirmed (never success).
      if (r.unconfirmedAfterRestart === true) continue;
      if (r.verb) out.push({ requestId: id, kind: 'awaiting_source_ack' });
    }
  }
  return out;
}

/** Archive must never split a merged allocation unit: every unarchived member must be in the same selection. */
function splitBlockers(events: LedgerEvent[], selected: string[], archived: Set<string>): ArchiveBlocker[] {
  const selectedSet = new Set(selected);
  const seen = new Set<string>();
  const out: ArchiveBlocker[] = [];
  for (const id of selected) {
    const members = unitMembers(latestAllocationForRequest(events, id));
    if (members.length <= 1) continue;
    if (members.some(m => !selectedSet.has(m) && !archived.has(m))) {
      const key = 'split:' + id;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ requestId: id, kind: 'merged_unit_split' });
    }
  }
  return out;
}

function buildPreview(events: LedgerEvent[], requestId: string, broker?: DshApprovalBroker): ArchivePreviewResult {
  const snapshots = requestSnapshots(events);
  const archived = archivedRequestIds(events);
  if (!snapshots.has(requestId)) return { ok: false, code: 'archive_request_not_found' };
  // Legacy held rows are read-only by product contract: session sweeps must never capture them.
  const legacyHeld = new Set(heldState(events).items.filter(item => item.legacy).map(item => item.id));
  const latestByAnchor = new Map<string, Allocation>();
  for (const e of events) {
    if (e.kind !== 'allocation') continue;
    const anchor = e.allocation.requestIds[0];
    if (!anchor) continue;
    const prev = latestByAnchor.get(anchor);
    if (!prev || (e.allocation.revision ?? 0) >= (prev.revision ?? 0)) latestByAnchor.set(anchor, e.allocation);
  }
  for (const a of latestByAnchor.values()) {
    if (!isAttnUnavailableReason(a.reason)) continue;
    for (const id of unitMembers(a)) legacyHeld.add(id);
  }
  if (legacyHeld.has(requestId)) return { ok: false, code: 'archive_readonly_held' };
  if (archived.has(requestId)) {
    return { ok: true, requestId, scope: 'request', count: 0, requestIds: [], selectionHash: 'archived', alreadyArchived: true, blockers: [] };
  }
  const key = usableSessionKey(snapshots.get(requestId));
  const scope: ArchiveScope = key ? 'source_session' : 'request';
  const requestIds = key
    ? [...snapshots.entries()].filter(([id, req]) => !archived.has(id) && !legacyHeld.has(id) && sameSessionKey(usableSessionKey(req), key)).map(([id]) => id).sort()
    : [requestId];
  const selectionHash = hash({ scope, source: key?.source ?? null, sessionId: key?.sessionId ?? null, requestIds });
  const blockers = [
    ...pendingBlockers(events, requestIds, snapshots, broker),
    ...splitBlockers(events, requestIds, archived),
  ].filter((b, i, arr) => arr.findIndex(x => x.requestId === b.requestId && x.kind === b.kind) === i);
  return {
    ok: true, requestId, scope, ...(key ? { source: key.source, sessionId: key.sessionId } : {}),
    count: requestIds.length, requestIds, selectionHash, alreadyArchived: false, blockers,
  };
}

export function previewArchive(input: { ledger: Ledger; requestId: string; broker?: DshApprovalBroker }): ArchivePreviewResult {
  return buildPreview(input.ledger.all(), input.requestId, input.broker);
}

function makeArchiveEvent(preview: ArchivePreview, reason: ArchiveReason, operationId: string | undefined, now: Date): ArchiveEvent {
  return {
    kind: 'archive', at: now.toISOString(), archiveId: randomUUID(), triggerRequestId: preview.requestId,
    requestIds: [...preview.requestIds], scope: preview.scope, actor: 'user', reason,
    ...(preview.scope === 'source_session' ? { source: preview.source, sessionId: preview.sessionId } : {}),
    ...(operationId ? { operationId } : {}),
  };
}

export function confirmArchive(input: {
  ledger: Ledger; requestId: string; selectionHash: string; broker?: DshApprovalBroker;
  reason?: ArchiveReason; operationId?: string; now?: Date;
}): ArchiveConfirmResult {
  const events = input.ledger.all();
  const preview = buildPreview(events, input.requestId, input.broker);
  if (!preview.ok) {
    if (preview.code === 'archive_readonly_held') return { ok: false, status: 409, code: 'archive_readonly_held' };
    return { ok: false, status: 404, code: 'archive_request_not_found' };
  }
  if (preview.alreadyArchived) return { ok: true, archived: true, idempotent: true, count: 0, requestIds: [], scope: preview.scope };
  if (preview.blockers.length) return { ok: false, status: 409, code: 'archive_blocked', blockers: preview.blockers, selectionHash: preview.selectionHash };
  if (input.selectionHash !== preview.selectionHash) return { ok: false, status: 409, code: 'archive_selection_changed', selectionHash: preview.selectionHash };
  const event = makeArchiveEvent(preview, input.reason ?? 'manual_archive', input.operationId, input.now ?? new Date());
  input.ledger.append(event);
  return { ok: true, archived: true, count: preview.count, requestIds: [...preview.requestIds], scope: preview.scope, archiveId: event.archiveId };
}

// ---- held-strip compatibility flow: preview first, then confirm with selectionHash ----
export interface HeldArchiveGroup {
  scope: ArchiveScope; source?: string; sessionId?: string; triggerRequestId: string;
  requestIds: string[]; selectionHash: string; count: number; heldCount: number;
}
export interface HeldArchivePlan {
  ok: true; groups: HeldArchiveGroup[]; totalCount: number; skipped: number; selectionHash: string; blockers: ArchiveBlocker[];
}
export function planHeldArchive(input: { ledger: Ledger; requestIds?: string[]; broker?: DshApprovalBroker }): HeldArchivePlan {
  const events = input.ledger.all();
  const state = heldState(events);
  const newHeld = state.items.filter(item => !item.legacy && item.request);
  const wanted = input.requestIds ? new Set(input.requestIds) : null;
  const candidates = wanted ? newHeld.filter(item => wanted.has(item.id)) : newHeld;
  const skipped = wanted ? [...wanted].filter(id => !newHeld.some(item => item.id === id)).length : 0;
  const groups = new Map<string, HeldArchiveGroup>();
  const blockers: ArchiveBlocker[] = [];
  for (const item of candidates) {
    const preview = buildPreview(events, item.id, input.broker);
    if (!preview.ok || preview.alreadyArchived) continue;
    const gkey = preview.scope === 'source_session' ? 's:' + preview.source + '\u0000' + preview.sessionId : 'r:' + item.id;
    const existing = groups.get(gkey);
    if (existing) { existing.heldCount++; continue; }
    groups.set(gkey, {
      scope: preview.scope, ...(preview.scope === 'source_session' ? { source: preview.source, sessionId: preview.sessionId } : {}),
      triggerRequestId: item.id, requestIds: [...preview.requestIds], selectionHash: preview.selectionHash, count: preview.count, heldCount: 1,
    });
    for (const b of preview.blockers) if (!blockers.some(x => x.requestId === b.requestId && x.kind === b.kind)) blockers.push(b);
  }
  const list = [...groups.values()];
  const totalCount = list.reduce((n, g) => n + g.count, 0);
  const selectionHash = list.length ? hash(list.map(g => ({ scope: g.scope, source: g.source ?? null, sessionId: g.sessionId ?? null, requestIds: g.requestIds })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))) : '';
  return { ok: true, groups: list, totalCount, skipped, selectionHash, blockers };
}

export function confirmHeldArchive(input: { ledger: Ledger; requestIds?: string[]; selectionHash: string; broker?: DshApprovalBroker; operationId?: string; now?: Date }):
  | { ok: true; archived: true; count: number; groups: number; skipped: number; requestIds: string[] }
  | { ok: false; status: 409; code: 'archive_blocked'; blockers: ArchiveBlocker[] }
  | { ok: false; status: 409; code: 'archive_selection_changed' } {
  const plan = planHeldArchive({ ledger: input.ledger, requestIds: input.requestIds, broker: input.broker });
  if (plan.blockers.length) return { ok: false, status: 409, code: 'archive_blocked', blockers: plan.blockers };
  if (input.selectionHash !== plan.selectionHash || !plan.groups.length) return { ok: false, status: 409, code: 'archive_selection_changed' };
  const events = input.ledger.all();
  const batch: ArchiveEvent[] = [];
  const now = input.now ?? new Date();
  for (const g of plan.groups) {
    const preview = buildPreview(events, g.triggerRequestId, input.broker);
    if (!preview.ok) return { ok: false, status: 409, code: 'archive_selection_changed' };
    if (preview.alreadyArchived) continue;
    if (preview.selectionHash !== g.selectionHash || preview.blockers.length) return { ok: false, status: 409, code: 'archive_selection_changed' };
    batch.push(makeArchiveEvent(preview, 'manual_archive', input.operationId, now));
  }
  if (!batch.length) return { ok: false, status: 409, code: 'archive_selection_changed' };
  input.ledger.appendAll(batch);
  const ids = [...new Set(batch.flatMap(e => e.requestIds))];
  return { ok: true, archived: true, count: ids.length, groups: batch.length, skipped: plan.skipped, requestIds: ids };
}

// ---- one-time historical cleanup (manual, owner-approved; never automatic) ----
export interface LegacyArchiveGroup {
  scope: ArchiveScope; source?: string; sessionId?: string; triggerRequestId: string; requestIds: string[]; selectionHash: string; count: number;
}
export interface LegacyArchivePlan {
  ok: true; groups: LegacyArchiveGroup[]; blockedGroups: Array<{ triggerRequestId: string; blockers: ArchiveBlocker[] }>;
  totalCount: number; selectionHash: string;
}
export function planLegacyLocalArchive(input: { ledger: Ledger; broker?: DshApprovalBroker }): LegacyArchivePlan {
  const events = input.ledger.all();
  const archived = archivedRequestIds(events);
  const seeds = new Set<string>();
  const latestByAnchor = new Map<string, Allocation>();
  for (const e of events) {
    if (e.kind !== 'allocation') continue;
    const anchor = e.allocation.requestIds[0];
    if (!anchor) continue;
    const prev = latestByAnchor.get(anchor);
    if (!prev || (e.allocation.revision ?? 0) >= (prev.revision ?? 0)) latestByAnchor.set(anchor, e.allocation);
  }
  for (const latest of latestByAnchor.values()) {
    if (!isNoAttention(latest)) continue;
    for (const id of unitMembers(latest)) if (!archived.has(id)) seeds.add(id);
  }
  const groups = new Map<string, LegacyArchiveGroup>();
  const blockedGroups: Array<{ triggerRequestId: string; blockers: ArchiveBlocker[] }> = [];
  const blockedKeys = new Set<string>();
  for (const seed of [...seeds].sort()) {
    if (archived.has(seed)) continue;
    const preview = buildPreview(events, seed, input.broker);
    if (!preview.ok || preview.alreadyArchived) continue;
    if (preview.blockers.length) {
      const key = preview.requestIds.join(',');
      if (!blockedKeys.has(key)) { blockedKeys.add(key); blockedGroups.push({ triggerRequestId: seed, blockers: preview.blockers }); }
      continue;
    }
    const gkey = preview.scope === 'source_session' ? 's:' + preview.source + '\u0000' + preview.sessionId : 'r:' + seed;
    if (groups.has(gkey)) continue;
    groups.set(gkey, {
      scope: preview.scope, ...(preview.scope === 'source_session' ? { source: preview.source, sessionId: preview.sessionId } : {}),
      triggerRequestId: seed, requestIds: [...preview.requestIds], selectionHash: preview.selectionHash, count: preview.count,
    });
  }
  const list = [...groups.values()];
  const totalCount = list.reduce((n, g) => n + g.count, 0);
  const selectionHash = list.length ? hash(list.map(g => ({ scope: g.scope, source: g.source ?? null, sessionId: g.sessionId ?? null, requestIds: g.requestIds })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))) : '';
  return { ok: true, groups: list, blockedGroups, totalCount, selectionHash };
}

export function confirmLegacyLocalArchive(input: { ledger: Ledger; selectionHash: string; broker?: DshApprovalBroker; operationId?: string; now?: Date }):
  | { ok: true; archived: true; count: number; groups: number; blockedGroups: number; requestIds: string[] }
  | { ok: false; status: 409; code: 'archive_selection_changed' } {
  const plan = planLegacyLocalArchive({ ledger: input.ledger, broker: input.broker });
  if (input.selectionHash !== plan.selectionHash || !plan.groups.length) return { ok: false, status: 409, code: 'archive_selection_changed' };
  const events = input.ledger.all();
  const batch: ArchiveEvent[] = [];
  const now = input.now ?? new Date();
  const operationId = input.operationId ?? 'legacy-local-cleanup-' + now.toISOString();
  for (const g of plan.groups) {
    const preview = buildPreview(events, g.triggerRequestId, input.broker);
    if (!preview.ok || preview.alreadyArchived || preview.selectionHash !== g.selectionHash || preview.blockers.length) return { ok: false, status: 409, code: 'archive_selection_changed' };
    batch.push(makeArchiveEvent(preview, 'legacy_local_cleanup', operationId, now));
  }
  if (!batch.length) return { ok: false, status: 409, code: 'archive_selection_changed' };
  input.ledger.appendAll(batch);
  const ids = [...new Set(batch.flatMap(e => e.requestIds))];
  return { ok: true, archived: true, count: ids.length, groups: batch.length, blockedGroups: plan.blockedGroups.length, requestIds: ids };
}
