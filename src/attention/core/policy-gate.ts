import type { Frame } from './types.js';

/** A policy is confirmed only when the active Frame lists its id. Missing list = no policy confirmed. */
export function confirmedPolicyIds(frame: Frame | null | undefined): Set<string> {
  return new Set(Array.isArray(frame?.raw?.policies) ? frame.raw.policies.filter((v): v is string => typeof v === 'string') : []);
}

export function isPolicyConfirmed(frame: Frame | null | undefined, policyId: string): boolean {
  return confirmedPolicyIds(frame).has(policyId);
}
