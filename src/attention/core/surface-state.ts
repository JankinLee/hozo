import type { Allocation, AttentionRequest, Distinction, Frame, LedgerEvent, ResolutionRecord } from './types.js';
import { allocationDeliveryState, isGlanceState, type DeliveryState } from './delivery-window.js';
import { resolveDistinction } from './distinction.js';
import { terminalStates, type TerminalState } from './terminal-state.js';
import { isNoAttention } from './allocation-semantics.js';
import { isCodexTerminalResolution } from './codex-approval-outcomes.js';

export { isGlanceState };

/**
 * Positive, single-authority classification for the attention surface.
 *
 * Every ledger-backed request gets exactly one bucket. Evidence flags (delivery/surfaced)
 * are carried as booleans and never choose a bucket by themselves. Unknown or incomplete
 * records go to needsRepair instead of being silently dropped or dumped into a residual
 * 'scheduled' bucket. See attention/workspace/proposals/n6-window-outside-semantics.md.
 */
export type SurfaceBucket =
  | 'focus'
  | 'glance'
  | 'upcoming'
  | 'missed'
  | 'pausedByHozo'
  | 'deferredByUser'
  | 'digest'
  | 'technical'
  | 'handled'
  | 'closed'
  | 'needsRepair';

export interface SurfaceUnit {
  id: string;
  allocation: Allocation;
  request?: AttentionRequest;
}

export interface SurfaceContext {
  frame?: Frame;
  now: Date;
  todayLocal: string;
  distinctions: Map<string, Distinction>;
  terminal: Map<string, TerminalState>;
  latestResolution: Map<string, ResolutionRecord>;
  /** Terminal states with invalid (unauthorized) a_attn success resolutions left out. */
  terminalWithoutInvalidAattn: Map<string, TerminalState>;
  /** Ledger positions: used to decide whether a pulledNow flag is newer than the last defer event. */
  lastDeferIndex: Map<string, number>;
  /** Latest user defer's promised return time (only the latest defer counts). */
  lastDeferUntil: Map<string, string>;
  lastAllocationIndex: Map<string, number>;
  delivered: Set<string>;
  surfaced: Set<string>;
}

export interface SurfaceClassification {
  bucket: SurfaceBucket;
  deliveryState?: DeliveryState;
  wasShown: boolean;
  repairReason?: string;
}

const DISPOSITIONS = new Set(['accept', 'reject', 'return', 'absorb']);
const FORMS = new Set(['now', 'batch', 'defer']);
const VISIBILITIES = new Set(['surfaced', 'listed', 'absorbed']);

export function localYmd(d: Date): string {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

export function isLocalYmd(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), da = Number(m[3]);
  const d = new Date(y, mo - 1, da);
  return d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === da;
}

export function buildSurfaceContext(events: LedgerEvent[], frame: Frame | undefined, now = new Date()): SurfaceContext {
  const distinctions = new Map<string, Distinction>();
  const latestResolution = new Map<string, ResolutionRecord>();
  const delivered = new Set<string>();
  const surfaced = new Set<string>();
  const lastDeferIndex = new Map<string, number>();
  const lastDeferUntil = new Map<string, string>();
  const lastAllocationIndex = new Map<string, number>();
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.kind === 'distinction') distinctions.set(e.distinction.id, e.distinction);
    else if (e.kind === 'resolution') latestResolution.set(e.resolution.requestId, e.resolution);
    else if (e.kind === 'delivery') delivered.add(e.requestId);
    else if (e.kind === 'surfaced') surfaced.add(e.requestId);
    else if (e.kind === 'defer') {
      lastDeferIndex.set(e.requestId, i);
      if (e.until) lastDeferUntil.set(e.requestId, e.until);
      else lastDeferUntil.delete(e.requestId);
    }
    else if (e.kind === 'allocation') {
      const aid = e.allocation.requestIds[0];
      if (aid) lastAllocationIndex.set(aid, i);
    }
  }
  const terminal = terminalStates(events);
  const invalidAattn = (e: LedgerEvent): boolean => e.kind === 'resolution' && e.resolution.by === 'a_attn' && e.resolution.status === 'succeeded' && e.resolution.authorization?.allowed !== true;
  const hasInvalid = events.some(invalidAattn);
  const terminalWithoutInvalidAattn = hasInvalid ? terminalStates(events.filter(e => !invalidAattn(e))) : terminal;
  return { frame, now, todayLocal: localYmd(now), distinctions, terminal, terminalWithoutInvalidAattn, lastDeferIndex, lastDeferUntil, lastAllocationIndex, latestResolution, delivered, surfaced };
}

export function classifySurfaceUnit(unit: SurfaceUnit, ctx: SurfaceContext): SurfaceClassification {
  const a = unit.allocation;
  const id = unit.id;
  const wasShown = ctx.delivered.has(id) || ctx.surfaced.has(id);
  // 0. Integrity gates: never guess a category for incomplete records.
  if (!unit.request) return { bucket: 'needsRepair', repairReason: 'missing-request', wasShown };
  if (!DISPOSITIONS.has(a.disposition) || !FORMS.has(a.form) || !VISIBILITIES.has(a.visibility)) {
    return { bucket: 'needsRepair', repairReason: 'invalid-allocation', wasShown };
  }
  if (a.windowDate && !isLocalYmd(a.windowDate)) return { bucket: 'needsRepair', repairReason: 'invalid-window-date', wasShown };
  if (!resolveDistinction(a, id, ctx.distinctions).ok) return { bucket: 'needsRepair', repairReason: 'invalid-cut', wasShown };

  const r = ctx.latestResolution.get(id);
  // An a_attn success without proved authorization must not close the obligation: `terminalWithoutInvalidAattn`
  // filters every such record in history (not only the latest resolution), so later failed attempts stay active too.
  const t = ctx.terminalWithoutInvalidAattn.get(id);
  // 1. Authoritative completed outcomes. An a_attn action counts only with a proved authorization + succeeded receipt.
  if (r && r.by === 'a_attn' && r.status === 'succeeded' && r.authorization?.allowed === true) {
    return { bucket: 'handled', wasShown };
  }
  if (t === 'ignored' || t === 'resolved' || t === 'delivered') return { bucket: 'closed', wasShown };
  // A terminal Codex approval record (source item outcome, source-cleared request, explicit
  // non-submission or unconfirmed outcome) is no longer an open user obligation: close the card.
  if (r && isCodexTerminalResolution(r)) return { bucket: 'closed', wasShown };

  // 1b. Active no-attention results are accepted but deliberately not delivered: listed as 无需关注.
  // They need real autonomy evidence (self_heal / low_risk_decide) and are not terminal outcomes.
  if (a.disposition === 'accept' && isNoAttention(a)) {
    if (a.autonomy?.allowed === true
      && (a.autonomy?.capability === 'self_heal' || a.autonomy?.capability === 'low_risk_decide')) return { bucket: 'digest', wasShown };
    return { bucket: 'needsRepair', repairReason: 'no-attention-without-authority', wasShown };
  }

  // 2. accept = an obligation that still belongs to you.
  if (a.disposition === 'accept') {
    // Precedence is ledger order: a pulledNow allocation only overrides deferred when that allocation
    // is newer than the last defer event. A later defer (which does not rewrite the allocation) wins.
    const pulledAfterDefer = !!a.pulledNow && (ctx.lastAllocationIndex.get(id) ?? -1) > (ctx.lastDeferIndex.get(id) ?? -1);
    // A valid promised return time (defer.until, latest defer wins) returns the item as a user resurfaced it.
    // Missing or invalid legacy until values never auto-return; the user must resurface explicitly.
    const until = ctx.lastDeferUntil.get(id);
    const untilMs = until ? Date.parse(until) : NaN;
    const deferReturnDue = t === 'deferred' && !pulledAfterDefer && Number.isFinite(untilMs) && untilMs <= ctx.now.getTime();
    if (t === 'deferred' && !pulledAfterDefer && !deferReturnDue) return { bucket: 'deferredByUser', wasShown }; // only a user `defer` event sets terminal=deferred
    const userNow = t === 'open' || deferReturnDue;
    // Machine/agent error states are read-only technical audit, not human obligations. A user's
    // Defer stays deferredByUser above; a user's Pull now, Resurface or due promise claims it.
    if (unit.request.kind === 'error' && !a.pulledNow && !userNow) return { bucket: 'technical', wasShown };
    const ds = allocationDeliveryState(a, ctx.frame, ctx.now, userNow);
    if (ds.due) return { bucket: isGlanceState(ds, a) ? 'glance' : 'focus', deliveryState: ds, wasShown };
    if (ds.kind === 'missed') return { bucket: 'missed', deliveryState: ds, wasShown };
    if (ds.kind === 'deferred') return { bucket: 'pausedByHozo', deliveryState: ds, wasShown };
    if (ds.kind === 'scheduled') {
      const futureDated = !!(a.windowDate && a.windowDate >= ctx.todayLocal);
      // A windowless now-form item is only 'missed' if it was actually shown/presented earlier.
      if (wasShown && !futureDated) return { bucket: 'missed', deliveryState: ds, wasShown };
      return { bucket: 'upcoming', deliveryState: ds, wasShown };
    }
    return { bucket: 'needsRepair', repairReason: 'unknown-delivery-state', deliveryState: ds, wasShown };
  }

  // 3. Non-accept outcomes: 'what happened' decides digest vs handled/closed.
  if (a.visibility === 'listed') return { bucket: 'digest', wasShown };
  if (a.visibility === 'absorbed') {
    if (a.autonomy?.allowed === true || String(a.reason ?? '').startsWith('matches never')) return { bucket: 'handled', wasShown };
    return { bucket: 'closed', wasShown }; // legacy absorption without an authority record
  }
  return { bucket: 'needsRepair', repairReason: 'non-accept-surfaced', wasShown };
}
