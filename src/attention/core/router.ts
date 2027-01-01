import { bucketOf, isQuiet, priorityFloor, reserveOf, underrepresented, type SpendState } from './budget.js';
import { windowIsActive } from './delivery-window.js';
import { autonomyAudit } from './autonomy.js';
import { isPolicyEffective } from './policy-gate.js';
import { applyValueCostForm, attentionCost, valueDensity } from './attention-value.js';
import { evidenceBackedUrgent, isDecisionShaped, resolveM10SourceReturn } from './decision-sufficiency.js';
import { LOW_RISK_OUTCOME_REASON } from './allocation-semantics.js';
import type { Allocation, AttentionRequest, AutonomyCalibration, Frame, JudgeSnapshot } from './types.js';

function matches(text: string, list: string[]): boolean {
  const t = text.toLowerCase();
  return list.some(item => item.length > 0 && t.includes(item.toLowerCase()));
}

function depthOrder(request: AttentionRequest): Array<'deep' | 'medium' | 'glance'> {
  if (request.class === 'decide' || request.class === 'deadline') return ['deep', 'medium', 'glance'];
  if (request.class === 'signal') return ['medium', 'deep', 'glance'];
  return ['glance', 'medium', 'deep'];
}

function pickWindowDetails(frame: Frame, request: AttentionRequest, now: Date, futureOnly = false): { id: string; date: string } | undefined {
  const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  // Look two weeks ahead: a weekly window that already started today must still find its next occurrence.
  for (let offset = 0; offset < 14; offset++) {
    const d = new Date(now);
    d.setDate(d.getDate() + offset);
    const day = dayNames[d.getDay()];
    const hhmm = offset === 0
      ? String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0')
      : '00:00';
    const candidates = frame.windows.filter(w => (!w.days || w.days.length === 0 || w.days.includes(day) || w.days.includes('all'))
      && (offset > 0 || (futureOnly ? w.start > hhmm : w.end > hhmm)));
    const date = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    for (const depth of depthOrder(request)) {
      const win = candidates.find(w => w.depth === depth);
      if (win) return { id: win.id, date };
    }
    if (candidates.length > 0) return { id: candidates[0].id, date };
  }
  return undefined;
}

function windowRef(frame: Frame, request: AttentionRequest, now: Date, futureOnly = false): { windowId?: string; windowDate?: string } {
  const p = pickWindowDetails(frame, request, now, futureOnly);
  return p ? { windowId: p.id, windowDate: p.date } : {};
}

function activeNowRef(frame: Frame, now: Date): { windowId?: string; windowDate?: string } {
  const w = (frame.windows || []).find(x => x.depth !== 'glance' && windowIsActive(x, now));
  if (!w) return {};
  const date = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
  return { windowId: w.id, windowDate: date };
}

const EMPTY_SPEND: SpendState = {
  deepUsed: 0,
  glanceUsed: 0,
  interruptionsLastHour: 0,
  byBucket: { exception: 0, monitor: 0, investment: 0 },
  total: 0,
};

export function route(
  request: AttentionRequest, frame: Frame, now: Date | undefined, spend: SpendState | undefined,
  judged: JudgeSnapshot | undefined, calibration: AutonomyCalibration,
): Allocation {
  now = now ?? new Date();
  const state = spend ?? EMPTY_SPEND;
  const p02 = isPolicyEffective(frame, 'P-ATTN-02');
  const selfHealAudit = autonomyAudit(frame, 'self_heal');
  const lowRiskAudit = autonomyAudit(frame, 'low_risk_decide');
  const selfHealHold = calibration.held.find(h => h.capability === 'self_heal');
  const lowRiskHold = calibration.held.find(h => h.capability === 'low_risk_decide');
  // A capability level alone is not enough: the policy that authorizes this low-risk decision must be confirmed by the Frame.
  const selfHealAutonomy = { ...selfHealAudit, allowed: selfHealAudit.allowed && p02 && !selfHealHold };
  const lowRiskAutonomy = { ...lowRiskAudit, allowed: lowRiskAudit.allowed && p02 && !lowRiskHold };
  const selfHealBlock = selfHealHold
    ? 'calibration hold (' + selfHealHold.memoryId + '): present for human'
    : !p02 ? 'policy P-ATTN-02 not confirmed: present for human'
    : 'autonomy below self_heal: present for human';
  const lowRiskBlock = lowRiskHold
    ? 'calibration hold (' + lowRiskHold.memoryId + '): present for human'
    : !p02 ? 'policy P-ATTN-02 not confirmed: present for human'
    : 'autonomy below low_risk_decide: present for human';
  // Only a hold that actually withholds an otherwise-allowed capability counts in allocation.calibration.held.
  const selfHealEffectiveHold = selfHealHold && selfHealAudit.allowed && p02 ? selfHealHold : undefined;
  const lowRiskEffectiveHold = lowRiskHold && lowRiskAudit.allowed && p02 ? lowRiskHold : undefined;
  const bucket = bucketOf(request);
  const cost = attentionCost(request);
  const density = judged ? valueDensity(judged.v, cost) : undefined;
  const base = {
    requestIds: [request.id],
    priority: request.priority,
    mergedFrom: [],
    priorRefs: [],
    bucket,
    cost,
    ...(density !== undefined ? { valueDensity: density } : {}),
    revision: 1,
    decidedAt: now.toISOString(),
  };

  if (matches(request.summary, frame.never)) {
    // Human never is a hard Frame boundary, not an A_hozo autonomy permission.
    return { ...base, disposition: 'reject', release: (selfHealAudit.allowed && p02) ? 'self_heal' : 'wait', execution: 'n/a', form: 'defer', visibility: 'absorbed', reason: 'matches never (human boundary)' };
  }
  if (judged?.boundary === 'never') {
    return { ...base, disposition: 'reject', release: (selfHealAudit.allowed && p02) ? 'self_heal' : 'wait', execution: 'n/a', form: 'defer', visibility: 'absorbed', reason: 'matches never (human boundary)' };
  }
  if (matches(request.summary, frame.outOfScope)) {
    if (!selfHealAutonomy.allowed) return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', autonomy: selfHealAutonomy, reason: selfHealBlock, ...(selfHealEffectiveHold ? { calibration: { held: ['self_heal'], memoryIds: [selfHealEffectiveHold.memoryId] } } : {}) };
    return { ...base, disposition: 'accept', release: 'self_heal', execution: 'n/a', form: 'batch', visibility: 'absorbed', autonomy: selfHealAutonomy, reason: 'matches outOfScope' };
  }
  if (judged?.boundary === 'outOfScope') {
    if (!selfHealAutonomy.allowed) return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', autonomy: selfHealAutonomy, reason: selfHealBlock, ...(selfHealEffectiveHold ? { calibration: { held: ['self_heal'], memoryIds: [selfHealEffectiveHold.memoryId] } } : {}) };
    return { ...base, disposition: 'accept', release: 'self_heal', execution: 'n/a', form: 'batch', visibility: 'absorbed', autonomy: selfHealAutonomy, reason: 'matches outOfScope' };
  }
  if (judged?.boundary === 'notManaged') {
    // Defensive path for a late judgment: notManaged should be dropped before ingestion when possible.
    return { ...base, disposition: 'reject', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'absorbed', reason: 'matches notManaged (human boundary)' };
  }
  // Only pure status sync / outcome reports are local no-attention records; stalled tasks, goal blocks and
  // decision intents always go through real allocation. A contradictory M10 that still needs choices also
  // blocks no-attention handling (fail closed).
  const intent = judged?.intent;
  const m10 = judged?.m10;
  // Decision-shaped verdicts (explicit decision-like intent, or class/kind indicating a decision) are never
  // no-attention records, even when the model omitted M10 or claimed the request was an outcome report.
  const decisionShape = isDecisionShaped(judged);
  const m10BlocksNoAttention = judged?.origin !== 'rule' && (decisionShape || (!!m10 && m10.sufficiency !== 'sufficient'));
  const nonActionStatus = judged?.origin !== 'rule' && !m10BlocksNoAttention && (intent === 'status_sync' || (intent === 'outcome_report' && judged?.class === 'outcome'));
  if (nonActionStatus && lowRiskAutonomy.allowed) {
    return { ...base, disposition: 'accept', release: 'n/a', execution: 'n/a', form: 'defer', visibility: 'absorbed', autonomy: lowRiskAutonomy, reason: 'status sync: local record' };
  }
  // M10 source-analysis return: unified resolver (A_hozo semantic/evidence verdict + channel capability + Frame capability grant).
  if (resolveM10SourceReturn(request, frame, judged).eligible) {
    return { ...base, disposition: 'return', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'absorbed', reason: 'm10: source analysis required' };
  }

  if (request.class === 'outcome' && !m10BlocksNoAttention) {
    if (!lowRiskAutonomy.allowed) return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', autonomy: lowRiskAutonomy, reason: lowRiskBlock, ...(lowRiskEffectiveHold ? { calibration: { held: ['low_risk_decide'], memoryIds: [lowRiskEffectiveHold.memoryId] } } : {}) };
    // Reading a result is a semantic classification. Source class=outcome is only a weak prior;
    // only a trusted model-backed judge (or a legacy LLM snapshot without origin) may authorize
    // low-risk no-attention handling. Without one, fail safe and present the outcome to the human.
    const trustedJudge = judged !== undefined && judged.origin !== 'rule';
    if (!trustedJudge) {
      return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', reason: 'outcome unjudged: present for human' };
    }
    // No-attention outcome handling is authorized by low_risk_decide, not by self_heal, and it
    // sends no release signal to the requester: release is n/a. The active record is accept +
    // visibility=absorbed; it is listed for audit as 无需关注 rather than delivered as attention.
    return { ...base, disposition: 'accept', release: 'n/a', execution: 'n/a', form: 'defer', visibility: 'absorbed', autonomy: lowRiskAutonomy, reason: LOW_RISK_OUTCOME_REASON };
  }

  // Urgent is an A_hozo evidence judgement, not a deterministic deadline/priority rule.
  const urgentEvidence = evidenceBackedUrgent(judged);
  const budget = frame.budget ?? {};
  const deepCap = typeof budget.deepPerDay === 'number' ? budget.deepPerDay : Number.POSITIVE_INFINITY;
  const glanceCap = typeof budget.glancePerDay === 'number' ? budget.glancePerDay : Number.POSITIVE_INFINITY;
  const interruptCap = typeof budget.interruptionsPerHour === 'number' ? budget.interruptionsPerHour : Number.POSITIVE_INFINITY;
  const floor = priorityFloor(frame, request);
  const quiet = isQuiet(frame, now);
  const investmentReserve = reserveOf(frame, 'investment') ?? 0;
  const reserveDue = bucket === 'investment' && investmentReserve > 0 && (state.byBucket.investment === 0 || underrepresented(frame, state, bucket));

  if (urgentEvidence) {
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', urgent: true, urgentBasis: urgentEvidence, reason: 'urgent override' };
  }
  if (quiet) {
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now, true), reason: 'quiet hours' };
  }
  if (floor !== undefined && request.priority < floor && !reserveDue) {
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now, true), reason: 'below priority floor' };
  }
  if (state.interruptionsLastHour >= interruptCap) {
    if (state.glanceUsed < glanceCap) {
      return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', visibility: 'listed', ...windowRef(frame, request, now), reason: 'interruption cap' };
    }
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now, true), reason: 'interruption and glance cap' };
  }
  if (state.deepUsed >= deepCap) {
    if (state.glanceUsed < glanceCap) {
      return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', visibility: 'listed', ...windowRef(frame, request, now), reason: 'deep cap' };
    }
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now, true), reason: 'deep and glance cap' };
  }
  if (judged) {
    const adjusted = applyValueCostForm(judged, request);
    if (adjusted.form === 'defer') {
      return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now, true), reason: adjusted.adjusted === 'batch_to_defer' ? 'judge batch demoted: low value/cost' : 'judge defer' };
    }
    if (adjusted.form === 'batch') {
      if (state.glanceUsed >= glanceCap) {
        return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now, true), reason: adjusted.adjusted === 'defer_to_batch' ? 'value/cost promotion but glance cap' : 'judge batch but glance cap' };
      }
      return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', visibility: 'listed', ...windowRef(frame, request, now), reason: adjusted.adjusted === 'defer_to_batch' ? 'judge defer promoted: high value/cost' : 'judge batch' };
    }
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', ...activeNowRef(frame, now), reason: 'judge now' };
  }
  if (request.class === 'decide' && request.priority >= 2) {
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', ...activeNowRef(frame, now), reason: 'decide with priority>=2' };
  }
  if (request.class === 'signal' && request.priority >= 1) {
    if (state.glanceUsed >= glanceCap) {
      return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now, true), reason: 'glance cap' };
    }
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', visibility: 'listed', ...windowRef(frame, request, now), reason: 'signal batched' };
  }

  if ((reserveDue || underrepresented(frame, state, bucket)) && state.glanceUsed < glanceCap) {
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', visibility: 'listed', ...windowRef(frame, request, now), reason: 'reserve boost' };
  }
  return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now, true), reason: 'default defer' };
}
