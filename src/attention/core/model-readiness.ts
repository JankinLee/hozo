/** Shared constant: A_attn is unavailable without BOTH usable Judge and Prepare LLMs. */
/** User-facing wording uses Hozo; internal identifiers may still say A_attn. */
export const ATTN_UNAVAILABLE_REASON = 'Hozo not ready: judge/prepare not configured';
/** A first-run placeholder Frame defines no real goals/boundaries, so it cannot authorize A_attn. */
export const BOOTSTRAP_FRAME_REASON = 'Hozo not ready: first-run frame not defined';
const LEGACY_REASONS = new Set(['A_attn unavailable: judge/prepare not configured', 'A_attn unavailable: first-run frame not defined']);
/** Recognize both current and legacy/no-attention reason strings for migration of old ledgers. */
export function isAttnUnavailableReason(reason: unknown): boolean {
  return reason === ATTN_UNAVAILABLE_REASON || reason === BOOTSTRAP_FRAME_REASON || (typeof reason === 'string' && LEGACY_REASONS.has(reason));
}
