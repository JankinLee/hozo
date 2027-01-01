import type { AttentionRequest, Form, JudgeSnapshot, VFactors } from './types.js';

/**
 * Attribution thresholds for the first value/cost allocation rule. They are deliberately simple M0-style
 * constants so offline replay can calibrate them; they are not Frame semantics.
 * Density = (v_disagree + v_monitor + v_option + v_risk) / c_i.
 */
export const VALUE_COST_BATCH_PROMOTE = 0.8;
export const VALUE_COST_BATCH_DEMOTE = 0.35;

function unit(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/**
 * c_i: a human-attention effort estimate, not a token or money cost. Base by class, plus real decision
 * burden (options, multi-question DSH asks, irreversible decisions, explicit decisions).
 */
export function attentionCost(request: AttentionRequest): number {
  let cost = request.class === 'deadline' || request.class === 'decide' ? 2 : request.class === 'signal' ? 1 : 0.5;
  if (request.kind === 'decision') cost += 0.25;
  const questions = Array.isArray(request.sourceRef?.questions) ? request.sourceRef.questions.length : 0;
  if (questions > 0) cost += Math.min(1, questions * 0.25);
  if ((request.grounds?.options ?? 0) >= 2) cost += 0.25;
  if (request.irreversible === true) cost += 0.25;
  return Math.round(cost * 100) / 100;
}

export function valueTotal(v: VFactors): number {
  return unit(v.disagreement) + unit(v.monitor) + unit(v.option) + unit(v.risk);
}

export function valueDensity(v: VFactors, cost: number): number {
  const safeCost = Number.isFinite(cost) && cost > 0 ? cost : 1;
  return Math.round((valueTotal(v) / safeCost) * 1000) / 1000;
}

export interface ValueCostFormDecision {
  form: Form;
  adjusted?: 'defer_to_batch' | 'batch_to_defer';
  cost: number;
  density: number;
}

/** Allocation-level use of v/c: only the borderline batch↔defer form is adjusted; now is never invented by a threshold. */
export function applyValueCostForm(judged: JudgeSnapshot, request: AttentionRequest): ValueCostFormDecision {
  const cost = attentionCost(request);
  const density = valueDensity(judged.v, cost);
  if (judged.form === 'defer' && density >= VALUE_COST_BATCH_PROMOTE) return { form: 'batch', adjusted: 'defer_to_batch', cost, density };
  if (judged.form === 'batch' && density < VALUE_COST_BATCH_DEMOTE) return { form: 'defer', adjusted: 'batch_to_defer', cost, density };
  return { form: judged.form, cost, density };
}
