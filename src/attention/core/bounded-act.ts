import type { AutonomyActionGrant, AutonomyAudit, Frame } from './types.js';
import { autonomyAudit, effectiveAutonomyLevel } from './autonomy.js';
import { isPolicyEffective } from './policy-gate.js';
import { BOUNDED_ACT_CAPABILITIES } from './source-action-contract.js';

export interface BoundedActMatch {
  grant: AutonomyActionGrant;
  verb: string;
  audit: AutonomyAudit;
}

/**
 * Find exactly one granted verb for a source capability at autonomy level 3.
 * Grants are exact (capability + verb); optional toolNames limits the DSH tool; optional policyId must be
 * Frame-confirmed; optional expiresAt is enforced. Ambiguous grants (e.g. both allow_once and reject) do not act.
 */
export function findBoundedActGrant(
  frame: Frame | null | undefined,
  capability: string,
  toolName?: string,
  now = new Date(),
  modelReady = true,
): BoundedActMatch | undefined {
  if (effectiveAutonomyLevel(frame, modelReady) < 3) return undefined;
  if (typeof toolName !== 'string' || toolName.trim().length === 0) return undefined;
  const audit = autonomyAudit(frame, 'bounded_act', modelReady);
  if (!audit.allowed) return undefined;
  const grants = (frame?.autonomy?.actionGrants ?? []).filter(g => g.capability === capability);
  const matching = grants.filter(g => {
    if (g.toolNames !== undefined && !g.toolNames.some(t => t.trim() === toolName.trim())) return false;
    if (g.expiresAt !== undefined) {
      const at = Date.parse(g.expiresAt);
      if (!Number.isFinite(at) || now.getTime() >= at) return false;
    }
  if (g.policyId !== undefined && !isPolicyEffective(frame, g.policyId)) return false;
    return true;
  });
  const verbs = [...new Set(matching.map(g => g.verb))];
  if (verbs.length !== 1) return undefined;
  const grant = matching.find(g => g.verb === verbs[0]);
  if (!grant) return undefined;
  return { grant, verb: grant.verb, audit };
}

/** True only when at least one candidate toolName actually passes the same gate. */
export function hasUsableBoundedActGrant(frame: Frame | null | undefined, now = new Date(), modelReady = true): boolean {
  const grants = frame?.autonomy?.actionGrants ?? [];
  // Only capabilities with a production consumer count: DSH approval and Claude PermissionRequest
  // (the shared contract whitelist is the single source of truth).
  for (const capability of BOUNDED_ACT_CAPABILITIES) {
    const tools = new Set<string>();
    let wildcardProbe = '__hozo_any_tool_probe__';
    while (grants.some(g => g.toolNames?.some(t => t.trim() === wildcardProbe))) wildcardProbe += '_';
    for (const g of grants) {
      if (g.capability !== capability) continue;
      if (g.verb !== 'allow_once' && g.verb !== 'reject') continue;
      if (g.toolNames === undefined) tools.add(wildcardProbe);
      else for (const t of g.toolNames) tools.add(t.trim());
    }
    for (const tool of tools) {
      if (findBoundedActGrant(frame, capability, tool, now, modelReady)) return true;
    }
  }
  return false;
}
