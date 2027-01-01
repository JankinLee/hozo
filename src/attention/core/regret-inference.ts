import type { Allocation, LedgerEvent, RegretKind } from './types.js';
import { isNoAttention } from './allocation-semantics.js';

/** Signals inferred from real user actions, never a required user-selected enum. */
export type LearningSignal = 'pull_now' | 'unpull' | 'defer' | 'edited' | 'ignore';
export type LearningCut = 'cutH' | 'cutJ' | 'window' | 'none';

export interface InferredRegret {
  id: string;
  requestId: string;
  at: string;
  signal: LearningSignal;
  type: RegretKind;
  cut: LearningCut;
  source?: string;
  /** only set when the prior allocation's policy directly explains the suppressed decision */
  policyId?: string;
  cutRef?: string;
  confidence: 'high' | 'medium' | 'low';
  evidence: string[];
}

/**
 * E3.a: read-only regret candidates inferred from actual action events. Nothing here mutates Frame or policy.
 * Attribution is deliberately conservative: no prior allocation, no causal policy, and no claim for unknown times.
 */
export function inferActionRegrets(events: LedgerEvent[]): InferredRegret[] {
  const out: InferredRegret[] = [];
  const seen = new Set<string>();
  const latest = new Map<string, Allocation>();
  const pullBaseline = new Map<string, Allocation>();
  const sourceByRequest = new Map<string, string>();
  for (const e of events) if (e.kind === 'request_received') sourceByRequest.set(e.request.id, e.request.source);
  const add = (r: Omit<InferredRegret, 'id'>) => {
    const key = r.signal + ':' + r.requestId;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...r, source: r.source ?? sourceByRequest.get(r.requestId), id: 'inferred:' + r.signal + ':' + r.requestId });
  };
  for (const e of events) {
    if (e.kind === 'allocation') {
      const id = e.allocation.requestIds[0];
      if (!id) continue;
      const prev = latest.get(id);
      if (e.allocation.pulledNow) {
        if (!pullBaseline.has(id) && prev) {
          const suppressed = isNoAttention(prev);
          if (suppressed) {
            add({ requestId: id, at: e.allocation.decidedAt, signal: 'pull_now', type: 'should_show', cut: 'cutJ', policyId: prev.policyRef, cutRef: prev.cutRef, confidence: 'medium', evidence: ['prior disposition=' + prev.disposition + ' visibility=' + prev.visibility, 'user pulled it to now'] });
          } else {
            add({ requestId: id, at: e.allocation.decidedAt, signal: 'pull_now', type: 'wrong_time', cut: 'window', cutRef: prev.cutRef, confidence: 'medium', evidence: ['prior accept form=' + prev.form + ' visibility=' + prev.visibility, 'user pulled it to now'] });
          }
          pullBaseline.set(id, prev);
        }
      }
      latest.set(id, e.allocation);
      continue;
    }
    if (e.kind === 'unpull') {
      const base = pullBaseline.get(e.requestId);
      add({ requestId: e.requestId, at: e.at, signal: 'unpull', type: 'wrong_time', cut: 'window', cutRef: base?.cutRef, confidence: 'low', evidence: ['user explicitly unpulled (recorded action)'] });
    }
    if (e.kind === 'defer') {
      const a = latest.get(e.requestId);
      add({ requestId: e.requestId, at: e.at, signal: 'defer', type: 'wrong_time', cut: 'window', cutRef: a?.cutRef, confidence: 'low', evidence: ['user deferred the item' + (a ? ' (prior form=' + a.form + ')' : '')] });
    }
    if (e.kind === 'acted' && e.edited === true) {
      const a = latest.get(e.requestId);
      add({ requestId: e.requestId, at: e.at, signal: 'edited', type: 'wrong_form', cut: 'cutJ', cutRef: a?.cutRef, confidence: 'high', evidence: ['user edited the delivered form'] });
    }
    if (e.kind === 'ignore') {
      const a = latest.get(e.requestId);
      add({ requestId: e.requestId, at: e.at, signal: 'ignore', type: 'should_not_show', cut: 'cutJ', cutRef: a?.cutRef, confidence: 'medium', evidence: ['user ignored the item'] });
    }
  }
  return out.sort((a, b) => (Date.parse(a.at) - Date.parse(b.at)) || a.id.localeCompare(b.id));
}

export interface LearningSummary { count: number; bySignal: Record<string, number>; byType: Record<string, number>; byCut: Record<string, number>; byPolicy: Record<string, number>; }
export function summarizeLearning(regrets: InferredRegret[]): LearningSummary {
  const bySignal: Record<string, number> = {}; const byType: Record<string, number> = {}; const byCut: Record<string, number> = {}; const byPolicy: Record<string, number> = {};
  for (const r of regrets) {
    bySignal[r.signal] = (bySignal[r.signal] ?? 0) + 1; byType[r.type] = (byType[r.type] ?? 0) + 1; byCut[r.cut] = (byCut[r.cut] ?? 0) + 1;
    if (r.policyId) byPolicy[r.policyId] = (byPolicy[r.policyId] ?? 0) + 1;
  }
  return { count: regrets.length, bySignal, byType, byCut, byPolicy };
}
