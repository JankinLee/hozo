/**
 * Single authority for the P5 accept/no-attention split.
 * Active producers write accept/reject/return. Legacy ledger records may still carry
 * disposition="absorb"; readers use these helpers instead of comparing the old token everywhere.
 */

export interface DispositionLike { disposition: string }
export interface AllocationResultLike { disposition: string; visibility?: string }
export interface OutcomeLike extends AllocationResultLike { reason?: string; autonomy?: { capability?: string; allowed?: boolean } }

/** New no-attention outcome reason; the legacy token "outcome absorbed" is read-only compatibility. */
export const LOW_RISK_OUTCOME_REASON = 'low-risk outcome: local record';

export function isLegacyAbsorb(a: DispositionLike): boolean {
  return a.disposition === 'absorb';
}

/** No-attention results (legacy absorb or active accept+visibility=absorbed). */
export function isNoAttention(a: AllocationResultLike): boolean {
  return isLegacyAbsorb(a) || (a.disposition === 'accept' && a.visibility === 'absorbed');
}

/** An accepted result that still belongs on the user's attention surface. */
export function isDeliverableAccept(a: AllocationResultLike): boolean {
  return a.disposition === 'accept' && !isNoAttention(a);
}

export function isTerminalDisposition(a: DispositionLike): boolean {
  return a.disposition === 'reject' || a.disposition === 'return';
}

/** Legacy outcome records used the token "outcome absorbed" inside reason; support them for reads only. */
export function hasLegacyOutcomeReason(a: { reason?: string }): boolean {
  return String(a.reason ?? '').split(' | ').some(part => part.trim() === 'outcome absorbed');
}

/** A no-attention record that came from low-risk outcome handling rather than self_heal/outOfScope. */
export function isNoAttentionOutcome(a: OutcomeLike): boolean {
  if (!isNoAttention(a)) return false;
  if (isLegacyAbsorb(a)) return a.autonomy?.capability === 'low_risk_decide' || hasLegacyOutcomeReason(a);
  return a.autonomy?.capability === 'low_risk_decide' && a.autonomy?.allowed === true;
}

export function isAuthorizedNoAttentionOutcome(a: OutcomeLike): boolean {
  return isNoAttentionOutcome(a) && a.autonomy?.allowed === true;
}
