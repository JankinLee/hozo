/** Fail-closed source-claim projection shared by the Judge write path and the read model. Pure reads.
 *  A declared completion/delivery claim is never a verified delivery or a source receipt; evidence-backed
 *  bases require verbatim excerpts from the request's own provided source text (summary/evidenceText). */
import type { ClaimAsserted, ClaimAssessment, ClaimBasis } from './types.js';

export const CLAIM_ASSERTED_VALUES: readonly ClaimAsserted[] = ['completed', 'partial', 'failed', 'status_only'];
export const CLAIM_BASIS_VALUES: readonly ClaimBasis[] = ['source_assertion', 'context_evidence', 'contradicted'];
const ASSERTED = new Set<string>(CLAIM_ASSERTED_VALUES);
const BASIS = new Set<string>(CLAIM_BASIS_VALUES);
const ALLOWED_KEYS = new Set(['asserted', 'basis', 'evidenceRefs', 'note']);
export const CLAIM_EVIDENCE_REFS_MAX = 8;
export const CLAIM_EVIDENCE_REF_MAX_CHARS = 300;
export const CLAIM_NOTE_MAX_CHARS = 300;

export interface ClaimSourceRequest {
  id?: unknown;
  summary?: unknown;
  evidenceText?: unknown;
  /** Source pointer ids (not source text): never acceptable as verbatim evidence. */
  evidenceRefs?: unknown;
}

/** Only the request's own summary and complete source evidence are claim-verification facts.
 *  Frame, memory and ledger records are deliberately excluded. */
export function claimRequestSourceTexts(request: ClaimSourceRequest | undefined): string[] {
  const out: string[] = [];
  if (!request) return out;
  if (typeof request.evidenceText === 'string' && request.evidenceText.trim()) out.push(request.evidenceText);
  if (typeof request.summary === 'string' && request.summary.trim()) out.push(request.summary);
  return out;
}

/** Validate shape/enums/bounds and land the claim fail-closed.
 *  - Invalid shape/enums/bounds/unknown keys -> undefined (omit the claim).
 *  - source_assertion -> everything except asserted/basis/optional bounded audit note is dropped.
 *  - context_evidence/contradicted -> every evidenceRef must be a non-empty, bounded, verbatim excerpt
 *    present in the request-provided source text (and not a request id/pointer id). If no refs or any
 *    ref fails, downgrade to source_assertion and clear invalid refs/note; never present unsupported proof. */
export function normalizeClaimAssessment(raw: unknown, sourceRequests: readonly (ClaimSourceRequest | undefined)[]): ClaimAssessment | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) if (!ALLOWED_KEYS.has(key)) return undefined;
  if (typeof r.asserted !== 'string' || !ASSERTED.has(r.asserted)) return undefined;
  if (typeof r.basis !== 'string' || !BASIS.has(r.basis)) return undefined;
  const asserted = r.asserted as ClaimAsserted;
  const basis = r.basis as ClaimBasis;

  let evidenceRefs: string[] | undefined;
  if (r.evidenceRefs !== undefined) {
    if (!Array.isArray(r.evidenceRefs) || r.evidenceRefs.length > CLAIM_EVIDENCE_REFS_MAX) return undefined;
    const refs: string[] = [];
    for (const entry of r.evidenceRefs) {
      if (typeof entry !== 'string') return undefined;
      const ref = entry.trim();
      if (!ref || ref.length > CLAIM_EVIDENCE_REF_MAX_CHARS) return undefined;
      refs.push(ref);
    }
    evidenceRefs = refs;
  }
  let note: string | undefined;
  if (r.note !== undefined) {
    if (typeof r.note !== 'string' || r.note.length > CLAIM_NOTE_MAX_CHARS) return undefined;
    const trimmed = r.note.trim();
    if (trimmed) note = trimmed;
  }
  if (basis === 'source_assertion') {
    return { asserted, basis, ...(note ? { note } : {}) };
  }
  if (!evidenceRefs || evidenceRefs.length === 0) return { asserted, basis: 'source_assertion' };
  const sourceTexts = sourceRequests.flatMap(claimRequestSourceTexts);
  const excluded = new Set<string>();
  for (const req of sourceRequests) {
    if (!req) continue;
    if (typeof req.id === 'string' && req.id.trim()) excluded.add(req.id.trim());
    if (Array.isArray(req.evidenceRefs)) {
      for (const id of req.evidenceRefs) if (typeof id === 'string' && id.trim()) excluded.add(id.trim());
    }
  }
  const verified: string[] = [];
  for (const ref of evidenceRefs) {
    if (excluded.has(ref)) return { asserted, basis: 'source_assertion' };
    if (!sourceTexts.some(text => text.includes(ref))) return { asserted, basis: 'source_assertion' };
    verified.push(ref);
  }
  if (verified.length === 0) return { asserted, basis: 'source_assertion' };
  return { asserted, basis, evidenceRefs: verified, ...(note ? { note } : {}) };
}
