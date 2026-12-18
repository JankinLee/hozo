import type { AttentionModelReadiness, AutonomyActionGrant, AutonomyAudit, AutonomyGrant, AutonomyLevel, Frame, LedgerEvent } from './types.js';
import { isPolicyConfirmed } from './policy-gate.js';
import { hasUsableBoundedActGrant } from './bounded-act.js';
import { inferActionRegrets } from './regret-inference.js';
import { ATTN_UNAVAILABLE_REASON } from './model-readiness.js';

export type AutonomyCapability = 'prepare_context' | 'self_heal' | 'reject_pseudo' | 'low_risk_decide' | 'bounded_act';

/** 2026-12-17 owner decision: default autonomy is highest (3); policies and exact actionGrants still gate effective capabilities. */
export const DEFAULT_AUTONOMY_LEVEL: AutonomyLevel = 3;
/** Older export name kept for compatibility; its value is now the highest default. */
export const LEGACY_DEFAULT_AUTONOMY_LEVEL: AutonomyLevel = DEFAULT_AUTONOMY_LEVEL;
export const AUTONOMY_CAPABILITIES: Record<AutonomyLevel, AutonomyCapability[]> = {
  0: [],
  1: ['prepare_context'],
  2: ['prepare_context', 'self_heal', 'reject_pseudo', 'low_risk_decide'],
  3: ['prepare_context', 'self_heal', 'reject_pseudo', 'low_risk_decide', 'bounded_act'],
};

export function isAutonomyLevel(v: unknown): v is AutonomyLevel {
  return v === 0 || v === 1 || v === 2 || v === 3;
}

export function effectiveAutonomyLevel(frame?: Frame | null, modelReady = true): AutonomyLevel {
  if (!modelReady) return 0;
  const l = frame?.autonomy?.level;
  return isAutonomyLevel(l) ? l : DEFAULT_AUTONOMY_LEVEL;
}

export function autonomyAllows(frame: Frame | null | undefined, capability: AutonomyCapability, modelReady = true): boolean {
  return AUTONOMY_CAPABILITIES[effectiveAutonomyLevel(frame, modelReady)].includes(capability);
}

export function autonomyAudit(frame: Frame | null | undefined, capability: AutonomyCapability, modelReady = true): AutonomyAudit {
  const level = effectiveAutonomyLevel(frame, modelReady);
  return { level, capability, allowed: AUTONOMY_CAPABILITIES[level].includes(capability) };
}

export function normalizeAutonomy(raw: unknown): AutonomyGrant | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const x = raw as Record<string, unknown>;
  if (!isAutonomyLevel(x.level)) return undefined;
  const out: AutonomyGrant = { level: x.level };
  if (x.grantedAt !== undefined) {
    if (typeof x.grantedAt !== 'string') return undefined;
    out.grantedAt = x.grantedAt;
  }
  if (x.evidence !== undefined) {
    if (!x.evidence || typeof x.evidence !== 'object' || Array.isArray(x.evidence)) return undefined;
    const e = x.evidence as Record<string, unknown>;
    const ev: NonNullable<AutonomyGrant['evidence']> = {};
    if (e.samples !== undefined) { if (typeof e.samples !== 'number' || !Number.isFinite(e.samples) || e.samples < 0) return undefined; ev.samples = e.samples; }
    if (e.regretRate !== undefined) { if (typeof e.regretRate !== 'number' || !Number.isFinite(e.regretRate) || e.regretRate < 0 || e.regretRate > 1) return undefined; ev.regretRate = e.regretRate; }
    if (e.note !== undefined) { if (typeof e.note !== 'string') return undefined; ev.note = e.note; }
    if (e.regretRequests !== undefined) { if (typeof e.regretRequests !== 'number' || !Number.isFinite(e.regretRequests) || e.regretRequests < 0) return undefined; ev.regretRequests = e.regretRequests; }
    if (e.derivedAt !== undefined) { if (typeof e.derivedAt !== 'string' || !Number.isFinite(Date.parse(e.derivedAt))) return undefined; ev.derivedAt = e.derivedAt; }
    if (e.regretSignals !== undefined) {
      if (!e.regretSignals || typeof e.regretSignals !== 'object' || Array.isArray(e.regretSignals)) return undefined;
      const signals: Record<string, number> = {};
      for (const [key, value] of Object.entries(e.regretSignals as Record<string, unknown>)) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
        signals[key] = value;
      }
      ev.regretSignals = signals;
    }
    out.evidence = ev;
  }
  if (x.actionGrants !== undefined) {
    if (!Array.isArray(x.actionGrants)) return undefined;
    const grants: AutonomyActionGrant[] = [];
    for (const rawGrant of x.actionGrants) {
      if (!rawGrant || typeof rawGrant !== 'object' || Array.isArray(rawGrant)) return undefined;
      const g = rawGrant as Record<string, unknown>;
      if (typeof g.capability !== 'string' || !g.capability.trim()) return undefined;
      if (typeof g.verb !== 'string' || !g.verb.trim()) return undefined;
      const grant: AutonomyActionGrant = { capability: g.capability.trim(), verb: g.verb.trim() };
      if (g.toolNames !== undefined) {
        if (!Array.isArray(g.toolNames) || !g.toolNames.every(v => typeof v === 'string' && v.length > 0)) return undefined;
        const names = [...new Set((g.toolNames as string[]).map(v => v.trim()).filter(Boolean))];
        if (names.length === 0) return undefined;
        grant.toolNames = names;
      }
      if (g.policyId !== undefined) { if (typeof g.policyId !== 'string' || !g.policyId) return undefined; grant.policyId = g.policyId; }
      if (g.expiresAt !== undefined) { if (typeof g.expiresAt !== 'string' || !Number.isFinite(Date.parse(g.expiresAt))) return undefined; grant.expiresAt = g.expiresAt; }
      if (g.grantedAt !== undefined) { if (typeof g.grantedAt !== 'string') return undefined; grant.grantedAt = g.grantedAt; }
      grants.push(grant);
    }
    if (grants.length > 0 && x.level < 3) return undefined;
    out.actionGrants = grants;
  }
  return out;
}

export type AutonomyTransitionCode = 'level-invalid' | 'samples-negative' | 'regret-rate-range';

export interface AutonomyTransitionProblem {
  code: AutonomyTransitionCode;
  message: string;
  targetLevel?: AutonomyLevel;
  required?: { samples: number; maxRegretRate: number };
  actual?: { samples?: number; regretRate?: number };
}

export function autonomyTransitionProblem(_prev: AutonomyGrant | undefined, next: AutonomyGrant | undefined): AutonomyTransitionProblem | null {
  if (!next) return null;
  if (!isAutonomyLevel(next.level)) return { code: 'level-invalid', message: 'autonomy.level must be 0..3' };
  const e = next.evidence;
  if (e?.samples !== undefined && e.samples < 0) return { code: 'samples-negative', message: 'autonomy evidence.samples must be >= 0', targetLevel: next.level };
  if (e?.regretRate !== undefined && (e.regretRate < 0 || e.regretRate > 1)) return { code: 'regret-rate-range', message: 'autonomy evidence.regretRate must be 0..1', targetLevel: next.level };
  // 2026-12-17 owner decision: any level may be chosen in either direction; no adjacent-only step restriction.
  return null;
}

export function autonomyTransitionError(prev: AutonomyGrant | undefined, next: AutonomyGrant | undefined): string | null {
  return autonomyTransitionProblem(prev, next)?.message ?? null;
}

/** Ledger-derived evidence for an autonomy grant. Never accepted from the client. */
export interface AutonomyAutoEvidence {
  samples: number;
  regretRequests: number;
  regretRate: number;
  regretSignals: Record<string, number>;
  derivedAt: string;
}

export function deriveAutonomyEvidence(events: LedgerEvent[] = [], now: Date = new Date()): AutonomyAutoEvidence {
  const sampleIds = new Set<string>();
  for (const event of events) if (event.kind === 'request_received') sampleIds.add(event.request.id);
  const inferred = inferActionRegrets(events).filter(r => sampleIds.has(r.requestId));
  const regretIds = new Set<string>();
  const regretSignals: Record<string, number> = {};
  for (const regret of inferred) {
    regretIds.add(regret.requestId);
    regretSignals[regret.signal] = (regretSignals[regret.signal] ?? 0) + 1;
  }
  const samples = sampleIds.size;
  return {
    samples,
    regretRequests: regretIds.size,
    regretRate: samples > 0 ? regretIds.size / samples : 0,
    regretSignals,
    derivedAt: now.toISOString(),
  };
}

export interface AutonomyCapabilityMeta {
  id: AutonomyCapability;
  label: string;
  level: AutonomyLevel;
  implemented: boolean;
  note: string;
}

/** Static truth table: what exists in code (implemented) separate from what the Frame currently grants. */
export const AUTONOMY_CAPABILITY_META: AutonomyCapabilityMeta[] = [
  { id: 'prepare_context', label: '准备上下文', level: 1, implemented: true, note: 'A1: judge/prepare context for an accepted request' },
  { id: 'self_heal', label: '自愈放行', level: 2, implemented: true, note: 'A2: absorb outOfScope / self-heal branch (decision only, not a source signal)' },
  { id: 'reject_pseudo', label: '打回伪注意力', level: 2, implemented: true, note: 'A2: escape guard return branch' },
  { id: 'low_risk_decide', label: '低风险自决', level: 2, implemented: true, note: 'A2: outcome absorb branch' },
  { id: 'bounded_act', label: '有界代行', level: 3, implemented: true, note: 'A3: exact actionGrants capability+verb matched; DSH approval + Claude permission paths implemented; no active Frame actionGrants' },
];

export interface AutonomyCapabilityStatus extends AutonomyCapabilityMeta {
  granted: boolean;
  uses: number;
  lastUsedAt?: string;
}

/**
 * Declared vs implemented vs granted vs actually-used, from code + Frame + ledger audit.
 * Uses count distinct requests with an explicit allowed audit of an IMPLEMENTED capability:
 * merge / pull-now revision copies dedupe by requestId, manual `prepared` events carry no audit,
 * unknown capability ids are ignored, timestamps compare numerically (not lexically).
 */
export function describeCapabilities(frame: Frame | null | undefined, events: LedgerEvent[] = [], modelReady = true): AutonomyCapabilityStatus[] {
  const level = effectiveAutonomyLevel(frame, modelReady);
  const granted = new Set<AutonomyCapability>(AUTONOMY_CAPABILITIES[level]);
  // 'granted' is effective, not level-only: policy gates and action grants must exist too.
  if (!isPolicyConfirmed(frame, 'P-ATTN-02')) granted.delete('low_risk_decide');
  if (!isPolicyConfirmed(frame, 'P-ATTN-02') && !isPolicyConfirmed(frame, 'P-ATTN-03')) granted.delete('self_heal');
  if (!isPolicyConfirmed(frame, 'P-ATTN-06')) granted.delete('reject_pseudo');
  if (!hasUsableBoundedActGrant(frame, new Date(), modelReady)) granted.delete('bounded_act');
  const implemented = new Set<string>(AUTONOMY_CAPABILITY_META.filter(meta => meta.implemented).map(meta => meta.id));
  const counts = new Map<AutonomyCapability, { n: number; at?: string; atMs?: number }>();
  const counted = new Set<string>();
  const recordUse = (rawCap: string, requestId: string, at: string) => {
    if (!implemented.has(rawCap)) return;
    const cap = rawCap as AutonomyCapability;
    const key = cap + ':' + requestId;
    if (counted.has(key)) return;
    counted.add(key);
    const cur = counts.get(cap) ?? { n: 0 };
    cur.n += 1;
    const ms = Date.parse(at);
    if (Number.isFinite(ms) && (cur.atMs === undefined || ms > cur.atMs)) { cur.at = at; cur.atMs = ms; }
    counts.set(cap, cur);
  };
  for (const ev of events) {
    if (ev.kind === 'allocation' && ev.allocation.autonomy?.allowed) {
      recordUse(ev.allocation.autonomy.capability, ev.allocation.requestIds[0] ?? '', ev.allocation.decidedAt);
    }
    if (ev.kind === 'prepared' && ev.prepared.autonomy?.allowed) {
      recordUse(ev.prepared.autonomy.capability, ev.requestId, ev.at);
    }
    if (ev.kind === 'resolution' && ev.resolution.by === 'a_attn' && ev.resolution.status === 'succeeded' && ev.resolution.authorization?.allowed) {
      recordUse(ev.resolution.authorization.capability, ev.resolution.requestId, ev.at);
    }
  }
  return AUTONOMY_CAPABILITY_META.map(meta => ({ ...meta, granted: granted.has(meta.id), uses: counts.get(meta.id)?.n ?? 0, lastUsedAt: counts.get(meta.id)?.at }));
}

export interface AutonomyCalibrationView {
  mode?: 'observe' | 'hold' | 'off';
  holds: Array<{ capability: string; memoryId: string; source: string; class?: string; kind?: string; expiresAt: string; reason: string }>;
  brief: string[];
}
const EMPTY_CALIBRATION_VIEW: AutonomyCalibrationView = { holds: [], brief: [] };

export function describeAutonomy(frame: Frame | null | undefined, events: LedgerEvent[] = [], now: Date = new Date(), calibration: AutonomyCalibrationView = EMPTY_CALIBRATION_VIEW, modelReadiness?: AttentionModelReadiness) {
  const ready = modelReadiness ? modelReadiness.ready : true;
  const configuredLevel = effectiveAutonomyLevel(frame);
  const level = effectiveAutonomyLevel(frame, ready);
  const autoEvidence = deriveAutonomyEvidence(events, now);
  const out = {
    level,
    grant: frame?.autonomy ?? null,
    capabilities: AUTONOMY_CAPABILITIES[level],
    legacyDefault: frame?.autonomy === undefined,
    capabilityStatus: describeCapabilities(frame, events, ready),
    autoEvidence,
    // Deprecated transition field kept for clients: the static evidence gate is gone (N3 W5). Evidence is descriptive only.
    evidenceGate: null,
    calibration,
    nextLevel: level < 3 ? level + 1 : null,
  };
  if (modelReadiness) {
    return {
      ...out,
      configuredLevel,
      attnReady: ready,
      modelReadiness,
      nextLevel: ready ? out.nextLevel : null,
      ...(ready ? {} : { disabledReason: ATTN_UNAVAILABLE_REASON }),
    };
  }
  return out;
}
