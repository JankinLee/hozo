/** Frame-scoped capability catalog, grant parsing and availability resolution. Pure reads.
 *  The catalog maps what Hozo can do and what deterministic gates still apply; it never decides
 *  scenario applicability (that is A_hozo semantic judgement). */
import type { CapabilityGrant, Frame } from './types.js';

export type CapabilityClass = 'A' | 'B' | 'C' | 'D';

export interface CapabilityDefinition {
  /** Stable capability id referenced by Frame capabilityGrants. */
  id: string;
  label: string;
  /** Authorization/side-effect class: A baseline, B local disposition, C external action, D memory/learning write. */
  class: CapabilityClass;
  /** Baseline mechanisms are always on and are not a permission switch. */
  requiresGrant: boolean;
  implemented: boolean;
  summary: string;
  /** Deterministic gates that still apply after a Frame grant (not scenario applicability). */
  evidenceGate?: string;
  /** Source/channel facts that still apply after a Frame grant. */
  channelAffordances?: string[];
}

export const M10_ASSESS_CAPABILITY = 'm10.assess';
export const M10_SELF_GATHER_CAPABILITY = 'm10.self_gather';
export const M10_SOURCE_RETURN_CAPABILITY = 'm10.source_return';
/** Provenance marker for grants that come from a preset default rather than an explicit user grant. */
export const PRESET_DEFAULT_GRANTED_BY = 'preset:general';

export const CAPABILITY_CATALOG: readonly CapabilityDefinition[] = [
  {
    id: M10_ASSESS_CAPABILITY,
    label: 'M10 decision-sufficiency assessment',
    class: 'A',
    requiresGrant: false,
    implemented: true,
    summary: 'A_hozo semantic assessment of decision shape and decision sufficiency on every Frame.',
    evidenceGate: 'trusted Judge snapshot; Judge schema; no coarse event/source/Frame-preset preclassification',
  },
  {
    id: M10_SELF_GATHER_CAPABILITY,
    label: 'M10 bounded local self-gather',
    class: 'A',
    requiresGrant: false,
    implemented: true,
    summary: 'At most one bounded local gather from Hozo-owned ledger/source facts and a re-judge; applies to every Frame.',
    evidenceGate: 'Judge self_gather_required; Hozo-owned facts only; once per request',
  },
  {
    id: M10_SOURCE_RETURN_CAPABILITY,
    label: 'M10 automatic source return',
    class: 'C',
    requiresGrant: true,
    implemented: true,
    summary: 'Automatically return a source_analysis_required decision to the source with bounded methodology/missing-grounds/impacts feedback; deny/reject only.',
    evidenceGate: 'trusted Judge; source_analysis_required; non-empty missing grounds and impacts; real source receipt; never allow/execute and never value_tradeoff',
    channelAffordances: ['Claude PermissionRequest deny message', 'DSH approval with m10Feedback / plugin agent.inject'],
  },
];

const PRESET_DEFAULT_GRANTS: ReadonlyMap<string, readonly CapabilityGrant[]> = new Map([
  ['general', [{ id: M10_SOURCE_RETURN_CAPABILITY, grantedBy: PRESET_DEFAULT_GRANTED_BY }]],
]);

/** Preset defaults are authorization data, not scenario predicates. Returns fresh grant copies. */
export function defaultCapabilityGrantsForPreset(preset: string | undefined): CapabilityGrant[] {
  const defaults = preset ? PRESET_DEFAULT_GRANTS.get(preset) : undefined;
  return defaults ? defaults.map(copyGrant) : [];
}

function copyGrant(grant: CapabilityGrant): CapabilityGrant {
  return { ...grant, ...(grant.evidenceRefs ? { evidenceRefs: [...grant.evidenceRefs] } : {}) };
}

function sameGrant(a: CapabilityGrant, b: CapabilityGrant): boolean {
  const refsA = a.evidenceRefs ?? [];
  const refsB = b.evidenceRefs ?? [];
  return a.id === b.id && a.grantedBy === b.grantedBy && a.grantedAt === b.grantedAt
    && refsA.length === refsB.length && refsA.every((value, index) => value === refsB[index]);
}

function presetOf(frame: Frame | null | undefined): string | undefined {
  return typeof frame?.raw?.preset === 'string' ? frame.raw.preset : undefined;
}

/** Validate and normalize the explicit Frame capabilityGrants field. Returns undefined on any invalid shape (fail closed).
 *  Unknown capability ids are preserved structurally for forward compatibility but never resolve as granted. */
export function normalizeCapabilityGrants(raw: unknown): CapabilityGrant[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: CapabilityGrant[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const g = item as Record<string, unknown>;
    if (typeof g.id !== 'string' || !g.id.trim()) return undefined;
    const id = g.id.trim();
    if (seen.has(id)) return undefined;
    seen.add(id);
    const grant: CapabilityGrant = { id };
    if (g.grantedBy !== undefined) {
      if (typeof g.grantedBy !== 'string' || !g.grantedBy.trim()) return undefined;
      grant.grantedBy = g.grantedBy.trim();
    }
    if (g.grantedAt !== undefined) {
      if (typeof g.grantedAt !== 'string' || !g.grantedAt.trim()) return undefined;
      grant.grantedAt = g.grantedAt.trim();
    }
    if (g.evidenceRefs !== undefined) {
      if (!Array.isArray(g.evidenceRefs) || g.evidenceRefs.some(v => typeof v !== 'string' || !v.trim())) return undefined;
      grant.evidenceRefs = [...new Set((g.evidenceRefs as string[]).map(v => v.trim()))];
    }
    out.push(grant);
  }
  return out;
}

export type CapabilityGrantSource = 'frame' | 'preset_default' | 'baseline' | 'none';
export type CapabilityAvailabilityReason = 'baseline' | 'granted' | 'preset_default' | 'no_grant' | 'unknown_capability';

export interface CapabilityAvailability {
  id: string;
  known: boolean;
  label?: string;
  class?: CapabilityClass;
  requiresGrant: boolean;
  granted: boolean;
  source: CapabilityGrantSource;
  reason: CapabilityAvailabilityReason;
  grant?: CapabilityGrant;
}

export function capabilityDefinition(id: string): CapabilityDefinition | undefined {
  return CAPABILITY_CATALOG.find(def => def.id === id);
}

/** The explicit grant list is authoritative whenever the Frame has the field (an explicit [] revokes defaults). */
function explicitGrants(frame: Frame | null | undefined): CapabilityGrant[] | undefined {
  if (!frame) return undefined;
  if (frame.capabilityGrants !== undefined) return frame.capabilityGrants;
  if (frame.raw && Object.prototype.hasOwnProperty.call(frame.raw, 'capabilityGrants')) return [];
  return undefined;
}

/** Resolve whether the Frame currently authorizes a capability and why. Does not consider request evidence or channels. */
export function resolveCapabilityGrant(frame: Frame | null | undefined, id: string): CapabilityAvailability {
  const def = capabilityDefinition(id);
  if (!def) return { id, known: false, requiresGrant: true, granted: false, source: 'none', reason: 'unknown_capability' };
  const base = { id, known: true, label: def.label, class: def.class, requiresGrant: def.requiresGrant };
  if (!def.requiresGrant) return { ...base, granted: true, source: 'baseline', reason: 'baseline' };
  const explicit = explicitGrants(frame);
  if (explicit !== undefined) {
    const grant = explicit.find(g => g.id === id);
    if (!grant) return { ...base, granted: false, source: 'none', reason: 'no_grant' };
    // Only an exact match with this Frame preset's actual default is preset provenance. A non-general
    // Frame (or any modified/owner grant) is always an explicit Frame grant, regardless of grantedBy text.
    const presetDefault = defaultCapabilityGrantsForPreset(presetOf(frame)).find(g => g.id === id);
    const isPresetDefault = !!presetDefault && sameGrant(grant, presetDefault);
    return {
      ...base,
      granted: true,
      source: isPresetDefault ? 'preset_default' : 'frame',
      reason: isPresetDefault ? 'preset_default' : 'granted',
      grant: copyGrant(grant),
    };
  }
  const presetGrant = defaultCapabilityGrantsForPreset(presetOf(frame)).find(g => g.id === id);
  if (presetGrant) {
    return { ...base, granted: true, source: 'preset_default', reason: 'preset_default', grant: presetGrant };
  }
  return { ...base, granted: false, source: 'none', reason: 'no_grant' };
}

export interface FrameCapabilityView {
  catalog: CapabilityDefinition[];
  explicitGrants: CapabilityGrant[];
  availability: CapabilityAvailability[];
}

/** Read-only view for API/read models: what exists, what this Frame explicitly grants, and resolved availability. */
export function frameCapabilityView(frame: Frame | null | undefined): FrameCapabilityView {
  return {
    catalog: CAPABILITY_CATALOG.map(def => ({ ...def, ...(def.channelAffordances ? { channelAffordances: [...def.channelAffordances] } : {}) })),
    explicitGrants: (frame?.capabilityGrants ?? []).map(copyGrant),
    availability: CAPABILITY_CATALOG.map(def => resolveCapabilityGrant(frame, def.id)),
  };
}

/** Compact A_hozo-readable Frame-section authorization status only; the Judge instructions carry the meaning. */
export function capabilityContextSummary(frame: Frame | null | undefined): string {
  const sourceReturn = resolveCapabilityGrant(frame, M10_SOURCE_RETURN_CAPABILITY);
  return 'frame.capabilityGrants: ' + M10_SOURCE_RETURN_CAPABILITY + '=' + (sourceReturn.granted ? 'granted' : 'not_granted');
}
