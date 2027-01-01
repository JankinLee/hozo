import type { Frame } from './types.js';

/** Policy ids that have a real runtime consumer in this codebase. A policy in YAML/Frame without
 *  an implementation here is a declaration, not an effective gate. P-ATTN-01 is intentionally not
 *  listed: the never boundary is enforced by Judge/Frame, not by a policy hit. */
export const IMPLEMENTED_POLICY_IDS: ReadonlySet<string> = new Set([
  'P-ATTN-02',
  'P-ATTN-04',
]);

/** Non-enumerable live library view attached by loadFrame after reading policies.yaml. Missing symbol = no library
 *  was readable (legacy/direct Frame objects), in which case the implemented gate alone applies as before. */
export const POLICY_ACTIVE_IDS = Symbol('hozo.policyActiveIds');

/** A policy is confirmed when the active Frame lists its id. Missing list = no policy confirmed. */
export function confirmedPolicyIds(frame: Frame | null | undefined): Set<string> {
  return new Set(Array.isArray(frame?.raw?.policies) ? frame.raw.policies.filter((v): v is string => typeof v === 'string') : []);
}

/** Effective = explicitly confirmed by the Frame, active in the policy library (when a library view was attached), AND
 *  actually implemented by the runtime. */
export function effectivePolicyIds(frame: Frame | null | undefined): Set<string> {
  const active = (frame as unknown as Record<symbol, ReadonlySet<string> | undefined> | null | undefined)?.[POLICY_ACTIVE_IDS];
  return new Set([...confirmedPolicyIds(frame)].filter(id => IMPLEMENTED_POLICY_IDS.has(id) && (active === undefined || active.has(id))));
}

export function isPolicyConfirmed(frame: Frame | null | undefined, policyId: string): boolean {
  return confirmedPolicyIds(frame).has(policyId);
}

export function isPolicyEffective(frame: Frame | null | undefined, policyId: string): boolean {
  return effectivePolicyIds(frame).has(policyId);
}
