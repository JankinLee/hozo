import type { Allocation, AttentionRequest, Form, Frame, LearningScope, LedgerEvent, RegretKind } from '../core/types.js';
import { readOptimization, startOptimization, saveOptimizationRecord, type OptimizationRecord } from './optimize.js';
import { inferActionRegrets, type InferredRegret, type LearningSignal, type LearningCut } from '../core/regret-inference.js';
import { isDeliverableAccept, isNoAttention } from '../core/allocation-semantics.js';
import { distinctRequestReceipts } from '../core/archive.js';
export { inferActionRegrets, summarizeLearning } from '../core/regret-inference.js';
export type { InferredRegret, LearningSignal, LearningCut } from '../core/regret-inference.js';

interface LearningRequestProfile { source?: string; class?: AttentionRequest['class']; kind?: AttentionRequest['kind']; }

/** Effective features per request in ledger order: request_received, overridden by later judge snapshots. */
function requestProfiles(events: LedgerEvent[]): Map<string, LearningRequestProfile> {
  const out = new Map<string, LearningRequestProfile>();
  for (const e of events) {
    if (e.kind === 'request_received') out.set(e.request.id, { source: e.request.source, class: e.request.class, kind: e.request.kind });
    else if (e.kind === 'judge') {
      const prev = out.get(e.requestId) ?? {};
      out.set(e.requestId, { ...prev, class: e.judged.class ?? prev.class, kind: e.judged.kind ?? prev.kind });
    }
  }
  return out;
}

function profileMatchesLearning(profile: LearningRequestProfile | undefined, source: string, scope: LearningScope | undefined): boolean {
  if (!profile || profile.source !== source) return false;
  if (scope?.class !== undefined && profile.class !== scope.class) return false;
  if (scope?.kind !== undefined && profile.kind !== scope.kind) return false;
  return true;
}

/** N4 P2-4: fixed-window counts restricted to the confirmed source + effective scope, never global traffic. */
function scopedEventWindowCounts(events: LedgerEvent[], profiles: Map<string, LearningRequestProfile>, source: string, scope: LearningScope | undefined, fromMs: number, toMs: number): { received: number; delivered: number } {
  let received = 0, delivered = 0;
  for (const e of distinctRequestReceipts(events)) {
    const t = Date.parse(e.at);
    if (!Number.isFinite(t) || t <= fromMs || t > toMs) continue;
    if (profileMatchesLearning(profiles.get(e.request.id), source, scope)) received++;
  }
  for (const e of events) {
    const t = Date.parse(e.at);
    if (!Number.isFinite(t) || t <= fromMs || t > toMs) continue;
    if (e.kind === 'delivery') {
      if (profileMatchesLearning(profiles.get(e.requestId), source, scope)) delivered++;
    }
  }
  return { received, delivered };
}

export interface LearningProposal {
  id: string;
  target: 'cutJ' | 'window';
  type: RegretKind;
  policyId?: string;
  count: number;
  regretIds: string[];
  sources: string[];
  signals: LearningSignal[];
  confidence: 'high' | 'medium' | 'low';
  suggestedChange: string;
  requiresHumanConfirm: true;
  /** N3 W5: optional effective class/kind scope; absent = legacy source-wide wildcard. */
  scope?: LearningScope;
  /** N3 W5: memory-derived proposals carry their evidence memory id. */
  memoryId?: string;
  origin?: 'memory' | 'legacy';
}

/** E3.b.a: group inferred regrets into reviewable optimization candidates. Never applies a Frame change. */
export function proposeLearningChanges(regrets: InferredRegret[]): LearningProposal[] {
  const groups = new Map<string, InferredRegret[]>();
  for (const r of regrets) {
    // Per-source groups keep the one-source apply guard reachable even when several sources show the same regret shape.
    const key = r.cut + ':' + r.type + ':' + (r.policyId ?? '') + ':' + (r.source ?? '');
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  const rank: Record<'low' | 'medium' | 'high', number> = { low: 0, medium: 1, high: 2 };
  return [...groups.entries()].map(([key, list]) => {
    const first = list[0];
    const signals = [...new Set(list.map(r => r.signal))].sort() as LearningSignal[];
    const confidence = list.map(r => r.confidence).sort((a, b) => rank[a] - rank[b])[0] as 'high' | 'medium' | 'low';
    const sources = [...new Set(list.map(r => r.source).filter((x): x is string => typeof x === 'string' && x.length > 0))].sort();
    const base = first.type === 'wrong_form'
      ? 'review the prepared form (signals: ' + signals.join(' + ') + ')'
      : first.cut === 'window'
        ? 'review the window/priority rule (signals: ' + signals.join(' + ') + ')'
        : 'review the suppression cut' + (first.policyId ? ' under ' + first.policyId : '') + ' (signals: ' + signals.join(' + ') + ')';
    const change = 'may indicate ' + first.type + ': ' + base;
    return { id: 'proposal:' + key, target: first.cut === 'window' ? 'window' as const : 'cutJ' as const, type: first.type, policyId: first.policyId, count: list.length, regretIds: list.map(x => x.id).sort(), sources, signals, confidence, suggestedChange: change, requiresHumanConfirm: true as const };
  }).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
}

/** E3.b: human-confirmed proposal becomes an optimization baseline; compare later with verifyLearningOptimization. */
export function startLearningOptimization(proposal: LearningProposal, input: { events: LedgerEvent[]; frame: Frame; now?: Date; days?: number }): OptimizationRecord {
  const now = input.now ?? new Date(); const rawDays = input.days ?? 7;
  const days = Number.isFinite(rawDays) ? Math.min(90, Math.max(1, Math.floor(rawDays))) : 0;
  const source = proposal.sources[0] ?? '';
  const baseline = days >= 1
    ? scopedEventWindowCounts(input.events, requestProfiles(input.events), source, proposal.scope, now.getTime() - days * 86400000, now.getTime())
    : undefined;
  // Success is an attention outcome, never a delivery count: a promotion needs the human to act on it,
  // a demotion needs the human to ignore it, and contrary outcomes fail verification in the fixed window.
  const evaluation = days >= 1 ? { endAt: new Date(now.getTime() + days * 86400000).toISOString(), baselineReceived: baseline!.received, metric: 'attention_outcome', minimumSupport: 1 } : undefined;
  return startOptimization({ events: input.events, frame: input.frame, rule: 'learning:' + proposal.id, change: proposal.suggestedChange, note: JSON.stringify({ proposalId: proposal.id, target: proposal.target, type: proposal.type, policyId: proposal.policyId, count: proposal.count, regretIds: proposal.regretIds, sources: proposal.sources, signals: proposal.signals, confidence: proposal.confidence, ...(proposal.scope ? { scope: proposal.scope } : {}), ...(proposal.memoryId ? { memoryId: proposal.memoryId } : {}), ...(evaluation ? { evaluation } : {}) }), days: input.days, now });
}


/** Derive the hypothesis expiry from the optimization record's predeclared fixed evaluation window. */
export function learningExpiresAt(record: OptimizationRecord): string | undefined {
  let note: any = {};
  try { note = JSON.parse(record.note ?? '{}'); } catch {}
  const endAt = note?.evaluation?.endAt;
  return typeof endAt === 'string' && Number.isFinite(Date.parse(endAt)) ? endAt : undefined;
}

/**
 * Build the confirmed `learning_applied` event for a proposal + optimization record.
 * A learning hypothesis is only applicable with a predeclared TTL: refuse to confirm one without it.
 */
export function learningAppliedEvent(
  record: OptimizationRecord,
  proposal: Pick<LearningProposal, 'id' | 'target' | 'type' | 'sources' | 'scope' | 'memoryId'>,
  now: Date = new Date(),
): Extract<LedgerEvent, { kind: 'learning_applied' }> {
  const expiresAt = learningExpiresAt(record);
  if (!expiresAt) throw new Error('learning optimization has no predeclared evaluation expiry; refusing to apply without TTL');
  const source = proposal.sources[0];
  if (!source) throw new Error('learning proposal has no source');
  return {
    kind: 'learning_applied', at: now.toISOString(), optimizationId: record.id, proposalId: proposal.id,
    target: proposal.target, ...(proposal.target === 'cutJ' ? { cutType: proposal.type } : {}), source, expiresAt,
    ...(proposal.scope ? { scope: proposal.scope } : {}), ...(proposal.memoryId ? { memoryId: proposal.memoryId } : {}),
  };
}

/** Build an explicit revocation event; later allocations stop applying this hypothesis. */
export function learningRevocationEvent(id: string, input: { events: LedgerEvent[]; now?: Date; reason?: string }): Extract<LedgerEvent, { kind: 'learning_revoked' }> {
  const record = readOptimization(id);
  if (!record.rule.startsWith('learning:')) throw new Error('not a learning optimization: ' + id);
  if (!input.events.some(e => e.kind === 'learning_applied' && e.optimizationId === id)) throw new Error('learning optimization has not been applied: ' + id);
  const ev: Extract<LedgerEvent, { kind: 'learning_revoked' }> = { kind: 'learning_revoked', at: (input.now ?? new Date()).toISOString(), optimizationId: id };
  if (input.reason) ev.reason = input.reason;
  return ev;
}

type LearningAppliedEvent = Extract<LedgerEvent, { kind: 'learning_applied' }>;

/**
 * Select the most recently confirmed hypothesis for the requested scope that is still active at
 * allocation.decidedAt. Revocation is ledger-ordered; re-confirming after a revocation reactivates it.
 * Legacy events without a valid expiresAt are ignored (no open-ended application).
 */
function activeLearning(events: LedgerEvent[], allocation: Allocation, matches: (e: LearningAppliedEvent) => boolean, applies?: (e: LearningAppliedEvent) => boolean): LearningAppliedEvent | undefined {
  const decided = Date.parse(allocation.decidedAt);
  if (!Number.isFinite(decided)) return undefined;
  const live = new Map<string, { event: LearningAppliedEvent; index: number }>();
  events.forEach((e, index) => {
    if (e.kind === 'learning_applied') live.set(e.optimizationId, { event: e, index });
    else if (e.kind === 'learning_revoked') live.delete(e.optimizationId);
  });
  let best: { event: LearningAppliedEvent; index: number } | undefined;
  for (const state of live.values()) {
    if (!matches(state.event)) continue;
    if (applies && !applies(state.event)) continue;
    if (typeof state.event.expiresAt !== 'string') continue;
    const expires = Date.parse(state.event.expiresAt);
    if (!Number.isFinite(expires) || decided > expires) continue;
    if (!best || state.index > best.index) best = state;
  }
  return best?.event;
}

export function verifyLearningOptimization(id: string, input: { events: LedgerEvent[]; frame: Frame; now?: Date }): OptimizationRecord {
  const record = readOptimization(id);
  if (!record.rule.startsWith('learning:')) throw new Error('not a learning optimization: ' + id);
  let note: any = {}; try { note = JSON.parse(record.note ?? '{}'); } catch {}
  {
    const applied = input.events.filter(e => e.kind === 'allocation' && e.allocation.learningOptimizationId === id) as Array<Extract<LedgerEvent, { kind: 'allocation' }>>;
    if (!applied.length) throw new Error('cannot verify learning optimization: no applied allocation change observed');
    const appliedEvent = input.events.find(e => e.kind === 'learning_applied' && e.optimizationId === id) as Extract<LedgerEvent, { kind: 'learning_applied' }> | undefined;
    if (!appliedEvent) throw new Error('missing matching learning_applied event for this learning optimization');
    if (appliedEvent.target !== note.target) throw new Error('learning_applied target does not match the confirmed proposal');
    if (note.target === 'cutJ' && appliedEvent.cutType !== note.type) throw new Error('learning_applied cutType does not match the confirmed proposal');
    if (!Array.isArray(note.sources) || note.sources.length !== 1 || appliedEvent.source !== note.sources[0]) throw new Error('learning_applied source does not match the confirmed proposal');
    if (appliedEvent.proposalId !== note.proposalId) throw new Error('learning_applied proposalId does not match the confirmed proposal');
    const changedId = applied[0].allocation.requestIds[0];
    const latest = [...input.events].reverse().find(e => e.kind === 'allocation' && e.allocation.requestIds.includes(changedId)) as Extract<LedgerEvent, { kind: 'allocation' }> | undefined;
    if (!latest || latest.allocation.learningOptimizationId !== id) throw new Error('latest allocation for the changed request no longer carries the learning change');
    const hit = latest;
    if (appliedEvent.scope) {
      const rid0 = hit.allocation.requestIds[0];
      const reqEv = input.events.find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === rid0);
      if (!reqEv) throw new Error('learning_applied scope cannot be verified: request_received missing');
      let cls: AttentionRequest['class'] | undefined = reqEv.request.class;
      let kind: AttentionRequest['kind'] | undefined = reqEv.request.kind;
      for (const e of input.events) {
        if (e === hit) break;
        if (e.kind === 'judge' && e.requestId === rid0) { cls = e.judged.class; kind = e.judged.kind; }
      }
      if (!learningScopeMatches(appliedEvent.scope, { class: cls, kind })) throw new Error('learning_applied scope does not match the applied request effective features');
    }
    if (Date.parse(hit.at) <= Date.parse(record.createdAt)) throw new Error('applied allocation is not later than the learning baseline');
    if (!Array.isArray(note.sources) || note.sources.length !== 1 || typeof note.sources[0] !== 'string' || !note.sources[0]) throw new Error('learning baseline is missing its confirmed source');
    if (note.target === 'cutJ') {
      if (note.type === 'should_show' && (hit.allocation.disposition !== 'accept' || hit.allocation.form !== 'now' || hit.allocation.visibility !== 'surfaced')) throw new Error('cutJ should_show allocation was not promoted to accept/now/surfaced');
      else if (note.type === 'should_not_show' && (hit.allocation.disposition !== 'accept' || hit.allocation.form !== 'batch' || hit.allocation.visibility !== 'surfaced')) throw new Error('cutJ should_not_show allocation was not demoted to accept/batch/surfaced');
      else if (note.type === 'should_not_show' && hit.allocation.urgent === true) throw new Error('cutJ should_not_show cannot verify an urgent allocation (the demotion had no surface effect)');
      else if (note.type !== 'should_show' && note.type !== 'should_not_show') throw new Error('cutJ wrong_form proposals are advisory only; no applied allocation expected');
    } else if (hit.allocation.form !== 'now' || hit.allocation.visibility !== 'surfaced') throw new Error('applied learning allocation did not change form to now/surfaced');
    const rid = hit.allocation.requestIds[0];
    const src = note.sources[0] as string;
    const req = input.events.find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === rid);
    if (!req || req.request.source !== src) throw new Error('applied learning allocation does not match the confirmed source');
    // A mechanical N:1 merge copies the already-applied allocation later; its prior delivery/acted outcome still counts.
    const followed = input.events.some(e => (e.kind === 'delivery' || e.kind === 'acted') && hit.allocation.requestIds.includes(e.requestId) && Date.parse(e.at) >= Date.parse(applied[0].at));
    if (!followed) throw new Error('cannot verify learning optimization: no delivered/acted outcome for the changed request');
  }
  const ev = note.evaluation;
  if (!ev || typeof ev.endAt !== 'string' || !Number.isFinite(Date.parse(ev.endAt)) || typeof ev.baselineReceived !== 'number') throw new Error('learning verification needs a predeclared fixed-window evaluation');
  if (ev.metric !== 'attention_outcome') throw new Error('learning verification needs a predeclared attention-outcome evaluation; delivered counts are not success criteria');
  const callerNow = input.now ?? new Date();
  if (callerNow.getTime() < Date.parse(ev.endAt)) throw new Error('fixed evaluation window not complete');
  const confirmedSource = typeof note.sources?.[0] === 'string' ? note.sources[0] : '';
  const after = scopedEventWindowCounts(input.events, requestProfiles(input.events), confirmedSource, note.scope, Date.parse(record.createdAt), Date.parse(ev.endAt));
  const summary = learningUseSummary(input.events).find(entry => entry.optimizationId === id);
  if (!summary) throw new Error('cannot verify learning optimization: no use evidence');
  const endMs = Date.parse(ev.endAt);
  const withinWindow = (at: string): boolean => { const t = Date.parse(at); return Number.isFinite(t) && t <= endMs; };
  const observed = summary.outcomes.filter(o => withinWindow(o.at));
  const contrary = summary.counterEvidence.filter(c => withinWindow(c.at));
  if (contrary.length > 0) {
    throw new Error('attention outcomes contradict this hypothesis: ' + [...new Set(contrary.map(c => c.classification))].join(', '));
  }
  // Promotion is supported by the human acting on the request; demotion by the human ignoring it.
  // Ignore/defer/unpull after a promotion and pull-now after a demotion are counter-evidence above.
  const supportiveKind: LearningOutcomeKind = note.target === 'cutJ' && note.type === 'should_not_show' ? 'ignore' : 'acted';
  const minimumSupport = ev.minimumSupport;
  if (typeof minimumSupport !== 'number' || !Number.isFinite(minimumSupport) || minimumSupport < 1) throw new Error('learning verification needs a predeclared minimum support count');
  const support = observed.filter(o => o.kind === supportiveKind);
  if (support.length < minimumSupport) throw new Error('fixed-window evaluation has no supporting attention outcome (' + supportiveKind + ') for a changed request');
  if (after.received < ev.baselineReceived) throw new Error('fixed-window evaluation negative received delta');
  const next: OptimizationRecord = { ...record, status: 'verified', verifiedAt: callerNow.toISOString() };
  delete next.after; delete next.delta;
  saveOptimizationRecord(next);
  return next;
}
function learningScopeMatches(scope: LearningScope | undefined, request?: Pick<AttentionRequest, 'class' | 'kind'>): boolean {
  if (!scope || (scope.class === undefined && scope.kind === undefined)) return true; // legacy source-wide = wildcard
  if (!request) return false; // fail-safe: a scoped hypothesis needs request features to apply
  if (scope.class !== undefined && scope.class !== request.class) return false;
  if (scope.kind !== undefined && scope.kind !== request.kind) return false;
  return true;
}

/** Apply a confirmed window hypothesis to every eligible allocation until expiresAt or revoke. */
export function applyWindowLearning(allocation: Allocation, events: LedgerEvent[], source: string | undefined, request?: Pick<AttentionRequest, 'class' | 'kind'>): void {
  if (!isDeliverableAccept(allocation) || allocation.release !== 'wait' || allocation.form !== 'defer') return;
  const learning = activeLearning(events, allocation, e => e.target === 'window' && (!e.source || e.source === source) && learningScopeMatches(e.scope, request));
  if (!learning) return;
  allocation.form = 'now';
  allocation.visibility = 'surfaced';
  delete allocation.windowId;
  delete allocation.windowDate;
  allocation.reason = 'learned window promotion';
  allocation.learningOptimizationId = learning.optimizationId;
}

/** E3.e: apply a confirmed cutJ hypothesis to every eligible allocation until expiresAt or revoke. */
export function applyCutJLearning(allocation: Allocation, events: LedgerEvent[], source: string | undefined, request?: Pick<AttentionRequest, 'class' | 'kind' | 'irreversible'>): void {
  if (!source) return;
  const canPromote = isNoAttention(allocation);
  // N4 P1-3: urgent/deadline/irreversible items stay in focus via `urgent` even if form=batch, so lowering them is not an effective change.
  const canDemote = allocation.disposition === 'accept' && allocation.form === 'now' && allocation.visibility === 'surfaced'
    && allocation.urgent !== true && request?.irreversible !== true && request?.class !== 'deadline';
  if (!canPromote && !canDemote) return;
  // N4 P1-2: choose the latest *applicable* hypothesis; a newer inapplicable cut type must not shadow an older one.
  const learning = activeLearning(events, allocation,
    e => e.target === 'cutJ' && e.source === source && !!e.cutType && learningScopeMatches(e.scope, request),
    e => (e.cutType === 'should_show' && canPromote) || (e.cutType === 'should_not_show' && canDemote));
  if (!learning) return;
  if (learning.cutType === 'should_show' && canPromote) {
    allocation.disposition = 'accept'; allocation.release = 'wait'; allocation.execution = 'human';
    allocation.form = 'now'; allocation.visibility = 'surfaced';
    delete allocation.windowId; delete allocation.windowDate;
    allocation.reason = 'learned cutJ resurface (pull-now after no-attention)';
    allocation.learningOptimizationId = learning.optimizationId;
  } else if (learning.cutType === 'should_not_show' && canDemote) {
    allocation.form = 'batch';
    delete allocation.windowId; delete allocation.windowDate;
    allocation.reason = 'learned cutJ demotion (glance instead of now)';
    allocation.learningOptimizationId = learning.optimizationId;
  }
  // wrong_form: advisory only; edited content alone cannot reliably define an allocation-form change.
}

export type LearningOutcomeKind = 'delivered' | 'acted' | 'ignore' | 'pull_now' | 'unpull' | 'defer' | 'resurface';

export interface LearningObservedOutcome {
  requestId: string;
  kind: LearningOutcomeKind;
  at: string;
  form?: Form;
  edited?: boolean;
  override?: boolean;
}

export interface LearningCounterEvidence {
  requestId: string;
  at: string;
  outcome: LearningOutcomeKind;
  /** prefixed `counterEvidence:`; an observed sequence only, never a causal claim */
  classification: string;
  note: string;
}

export interface LearningUseSummaryEntry {
  optimizationId: string;
  proposalId?: string;
  target?: 'window' | 'cutJ';
  cutType?: RegretKind;
  source?: string;
  expiresAt?: string;
  scope?: LearningScope;
  /** present only while a revocation has not been followed by a new confirmation */
  revokedAt?: string;
  uses: number;
  requestIds: string[];
  outcomes: LearningObservedOutcome[];
  counterEvidence: LearningCounterEvidence[];
}

export type LearningUseSummary = LearningUseSummaryEntry[];

interface ObservedOutcomeShape {
  kind: LearningOutcomeKind;
  requestIds: string[];
  form?: Form;
  edited?: boolean;
  override?: boolean;
}

function observedOutcomeShape(e: LedgerEvent): ObservedOutcomeShape | undefined {
  if (e.kind === 'delivery' || e.kind === 'acted') {
    const shape: ObservedOutcomeShape = { kind: e.kind === 'delivery' ? 'delivered' : 'acted', requestIds: [e.requestId] };
    if (e.form !== undefined) shape.form = e.form;
    if (e.edited !== undefined) shape.edited = e.edited;
    if (e.override !== undefined) shape.override = e.override;
    return shape;
  }
  if (e.kind === 'ignore' || e.kind === 'unpull' || e.kind === 'defer' || e.kind === 'resurface') return { kind: e.kind, requestIds: [e.requestId] };
  if (e.kind === 'allocation' && e.allocation.pulledNow === true) return { kind: 'pull_now', requestIds: e.allocation.requestIds };
  return undefined;
}

function counterEvidenceClassification(applied: LearningAppliedEvent | undefined, outcome: LearningOutcomeKind): string | undefined {
  if (!applied) return undefined;
  if (applied.target === 'window' && (outcome === 'unpull' || outcome === 'defer' || outcome === 'ignore')) return 'counterEvidence:window_promotion_followed_by_' + outcome;
  if (applied.target === 'cutJ' && applied.cutType === 'should_show' && outcome === 'ignore') return 'counterEvidence:should_show_promotion_followed_by_ignore';
  if (applied.target === 'cutJ' && applied.cutType === 'should_not_show' && outcome === 'pull_now') return 'counterEvidence:should_not_show_demotion_followed_by_pull_now';
  return undefined;
}

/**
 * Observational use/evidence summary derived from ledger order (no extra use event required).
 * `uses` counts DISTINCT requests whose allocation carried learningOptimizationId (repeated allocations/revisions for the same request are not
 * additional uses), excluding mechanical N:1 merge copies; `outcomes` are later events for those
 * requests (after the request's first use). `counterEvidence` lists observed contrary outcomes and
 * never asserts that the hypothesis caused them.
 */
export function learningUseSummary(events: LedgerEvent[]): LearningUseSummary {
  const appliedById = new Map<string, LearningAppliedEvent>();
  const revokedAt = new Map<string, string>();
  for (const e of events) {
    if (e.kind === 'learning_applied') { appliedById.set(e.optimizationId, e); revokedAt.delete(e.optimizationId); }
    else if (e.kind === 'learning_revoked') revokedAt.set(e.optimizationId, e.at);
  }
  const entries = new Map<string, LearningUseSummaryEntry>();
  const firstUse = new Map<string, Map<string, number>>();
  const ensure = (id: string): LearningUseSummaryEntry => {
    const existing = entries.get(id);
    if (existing) return existing;
    const applied = appliedById.get(id);
    const entry: LearningUseSummaryEntry = { optimizationId: id, uses: 0, requestIds: [], outcomes: [], counterEvidence: [] };
    if (applied?.proposalId) entry.proposalId = applied.proposalId;
    if (applied?.target) entry.target = applied.target;
    if (applied?.cutType) entry.cutType = applied.cutType;
    if (applied?.source) entry.source = applied.source;
    if (applied?.expiresAt) entry.expiresAt = applied.expiresAt;
    if (applied?.scope) entry.scope = applied.scope;
    if (revokedAt.has(id)) entry.revokedAt = revokedAt.get(id);
    entries.set(id, entry);
    firstUse.set(id, new Map());
    return entry;
  };
  for (const id of appliedById.keys()) ensure(id);
  for (const id of revokedAt.keys()) ensure(id);

  events.forEach((e, index) => {
    if (e.kind !== 'allocation' || !e.allocation.learningOptimizationId) return;
    // An N:1 merge keeps the learned marker for attribution/verify, but it is the same
    // application carried to a merged request, not an additional use.
    if (e.allocation.mergedFrom.length > 0) return;
    const id = e.allocation.learningOptimizationId;
    const entry = ensure(id);
    const usesAt = firstUse.get(id)!;
    let addedUses = 0;
    for (const rid of new Set(e.allocation.requestIds)) {
      if (!usesAt.has(rid)) { usesAt.set(rid, index); addedUses++; }
      if (!entry.requestIds.includes(rid)) entry.requestIds.push(rid);
    }
    entry.uses += addedUses;
  });

  events.forEach((e, index) => {
    const shape = observedOutcomeShape(e);
    if (!shape) return;
    for (const [id, entry] of entries) {
      const usesAt = firstUse.get(id)!;
      if (!usesAt.size) continue;
      for (const requestId of usesAt.keys()) {
        if (!shape.requestIds.includes(requestId)) continue;
        if (index <= usesAt.get(requestId)!) continue;
        const outcome: LearningObservedOutcome = { requestId, kind: shape.kind, at: e.at };
        if (shape.form !== undefined) outcome.form = shape.form;
        if (shape.edited !== undefined) outcome.edited = shape.edited;
        if (shape.override !== undefined) outcome.override = shape.override;
        entry.outcomes.push(outcome);
        const classification = counterEvidenceClassification(appliedById.get(id), shape.kind);
        if (classification) entry.counterEvidence.push({ requestId, at: e.at, outcome: shape.kind, classification, note: 'observational, not causal' });
      }
    }
  });

  return [...entries.values()].sort((a, b) => a.optimizationId.localeCompare(b.optimizationId));
}

/** Confirming a new hypothesis supersedes any still-active hypothesis for the same target+source scope (all cutJ types share the source scope that applyCutJLearning uses). */
export function learningSupersedeEvents(events: LedgerEvent[], proposal: Pick<LearningProposal, 'target' | 'type' | 'sources' | 'scope'>, now: Date = new Date()): Extract<LedgerEvent, { kind: 'learning_revoked' }>[] {
  const source = proposal.sources[0]; if (!source) return [];
  const scopeKey = (scope: LearningScope | undefined): string => scope ? (scope.class ?? '') + '|' + (scope.kind ?? '') : '';
  const wantedScope = scopeKey(proposal.scope);
  const out: Extract<LedgerEvent, { kind: 'learning_revoked' }>[] = [];
  for (const entry of learningUseSummary(events)) {
    if (entry.revokedAt || entry.target !== proposal.target || entry.source !== source) continue;
    if (scopeKey(entry.scope) !== wantedScope) continue; // scoped confirmations revoke only their own scope
    if (entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= now.getTime()) continue;
    out.push(learningRevocationEvent(entry.optimizationId, { events, now, reason: 'superseded by new confirmation for same target+source scope' }));
  }
  return out;
}

export function learningApplyError(p: LearningProposal): string | undefined {
  if (p.sources.length !== 1 || typeof p.sources[0] !== 'string' || !p.sources[0].trim()) return 'learning proposal must identify exactly one non-empty source before applying';
  if (p.target === 'window') {
    if (p.signals.some(s => s === 'defer' || s === 'unpull')) return 'defer/unpull window proposals are advisory: they cannot be applied as a promotion';
    return undefined;
  }
  if (p.target === 'cutJ') {
    if (p.type !== 'should_show' && p.type !== 'should_not_show') return 'wrong_form/invalid cutJ proposals are advisory only: edited content does not define an allocation-form change';
    if (p.type === 'should_show' && !p.signals.includes('pull_now')) return 'cutJ should_show requires pull_now signal evidence';
    if (p.type === 'should_not_show' && !p.signals.includes('ignore')) return 'cutJ should_not_show requires ignore signal evidence';
    if (p.signals.some(s => s === 'defer' || s === 'unpull')) return 'defer/unpull cutJ proposals are advisory only';
    return undefined;
  }
  return 'unsupported learning target';
}
