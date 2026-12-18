import { bucketOf, isQuiet, priorityFloor, reserveOf, underrepresented, type SpendState } from './budget.js';
import { windowIsActive } from './delivery-window.js';
import { autonomyAudit } from './autonomy.js';
import { isPolicyConfirmed } from './policy-gate.js';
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

function pickWindowDetails(frame: Frame, request: AttentionRequest, now: Date): { id: string; date: string } | undefined {
  const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  for (let offset = 0; offset < 7; offset++) {
    const d = new Date(now);
    d.setDate(d.getDate() + offset);
    const day = dayNames[d.getDay()];
    const hhmm = offset === 0
      ? String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0')
      : '00:00';
    const candidates = frame.windows.filter(w => (!w.days || w.days.includes(day) || w.days.includes('all')) && w.end > hhmm);
    const date = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    for (const depth of depthOrder(request)) {
      const win = candidates.find(w => w.depth === depth);
      if (win) return { id: win.id, date };
    }
    if (candidates.length > 0) return { id: candidates[0].id, date };
  }
  return undefined;
}

function windowRef(frame: Frame, request: AttentionRequest, now: Date): { windowId?: string; windowDate?: string } {
  const p = pickWindowDetails(frame, request, now);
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
  const p02 = isPolicyConfirmed(frame, 'P-ATTN-02');
  const selfHealAudit = autonomyAudit(frame, 'self_heal');
  const rejectAutonomy = autonomyAudit(frame, 'reject_pseudo');
  const lowRiskAudit = autonomyAudit(frame, 'low_risk_decide');
  const selfHealHold = calibration.held.find(h => h.capability === 'self_heal');
  const lowRiskHold = calibration.held.find(h => h.capability === 'low_risk_decide');
  // A capability level alone is not enough: the policy that authorizes this low-risk decision must be confirmed by the Frame.
  const selfHealAutonomy = { ...selfHealAudit, allowed: selfHealAudit.allowed && p02 && !selfHealHold };
  const lowRiskAutonomy = { ...lowRiskAudit, allowed: lowRiskAudit.allowed && p02 && !lowRiskHold };
  const selfHealBlock = selfHealHold
    ? 'calibration hold (' + selfHealHold.memoryId + '): present for human'
    : selfHealAudit.allowed ? 'policy P-ATTN-02 not confirmed: present for human' : 'autonomy below self_heal: present for human';
  const lowRiskBlock = lowRiskHold
    ? 'calibration hold (' + lowRiskHold.memoryId + '): present for human'
    : lowRiskAudit.allowed ? 'policy P-ATTN-02 not confirmed: present for human' : 'autonomy below low_risk_decide: present for human';
  // Only a hold that actually withholds an otherwise-allowed capability counts in allocation.calibration.held.
  const selfHealEffectiveHold = selfHealHold && selfHealAudit.allowed && p02 ? selfHealHold : undefined;
  const lowRiskEffectiveHold = lowRiskHold && lowRiskAudit.allowed && p02 ? lowRiskHold : undefined;
  const bucket = bucketOf(request);
  const base = {
    requestIds: [request.id],
    priority: request.priority,
    mergedFrom: [],
    priorRefs: [],
    bucket,
    revision: 1,
    decidedAt: now.toISOString(),
  };

  if (matches(request.summary, frame.never)) {
    // Human never is a hard Frame boundary, not an A_hozo autonomy permission.
    return { ...base, disposition: 'reject', release: (selfHealAudit.allowed && p02) ? 'self_heal' : 'wait', execution: 'n/a', form: 'defer', visibility: 'absorbed', reason: 'matches never (human boundary)' };
  }
  if (matches(request.summary, frame.outOfScope)) {
    if (!selfHealAutonomy.allowed) return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', autonomy: selfHealAutonomy, reason: selfHealBlock, ...(selfHealEffectiveHold ? { calibration: { held: ['self_heal'], memoryIds: [selfHealEffectiveHold.memoryId] } } : {}) };
    return { ...base, disposition: 'absorb', release: 'self_heal', execution: 'n/a', form: 'batch', visibility: 'listed', autonomy: selfHealAutonomy, reason: 'matches outOfScope' };
  }
  if (request.class === 'outcome') {
    if (!lowRiskAutonomy.allowed) return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', autonomy: lowRiskAutonomy, reason: lowRiskBlock, ...(lowRiskEffectiveHold ? { calibration: { held: ['low_risk_decide'], memoryIds: [lowRiskEffectiveHold.memoryId] } } : {}) };
    // Reading a result is a semantic classification. Source class=outcome is only a weak prior;
    // only a trusted model-backed judge (or a legacy LLM snapshot without origin) may authorize
    // low-risk auto-absorb. Without one, fail safe and present the outcome to the human.
    const trustedJudge = judged !== undefined && judged.origin !== 'rule';
    if (!trustedJudge) {
      return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', reason: 'outcome unjudged: present for human' };
    }
    // outcome auto-absorb is authorized by low_risk_decide, not by the self_heal capability, and it
    // sends no release signal to the requester: release is n/a. form stays 'defer' only as the
    // recorded delivery-form slot; visibility='absorbed' means nothing is actually delivered.
    return { ...base, disposition: 'absorb', release: 'n/a', execution: 'n/a', form: 'defer', visibility: 'absorbed', autonomy: lowRiskAutonomy, reason: 'outcome absorbed' };
  }

  const dueSoon = request.deadline
    ? new Date(request.deadline).getTime() - now.getTime() <= 2 * 3600 * 1000
    : false;
  const urgent = request.class === 'deadline' || request.irreversible === true || dueSoon;
  const budget = frame.budget ?? {};
  const deepCap = typeof budget.deepPerDay === 'number' ? budget.deepPerDay : Number.POSITIVE_INFINITY;
  const glanceCap = typeof budget.glancePerDay === 'number' ? budget.glancePerDay : Number.POSITIVE_INFINITY;
  const interruptCap = typeof budget.interruptionsPerHour === 'number' ? budget.interruptionsPerHour : Number.POSITIVE_INFINITY;
  const floor = priorityFloor(frame, request);
  const quiet = isQuiet(frame, now);
  const investmentReserve = reserveOf(frame, 'investment') ?? 0;
  const reserveDue = bucket === 'investment' && investmentReserve > 0 && (state.byBucket.investment === 0 || underrepresented(frame, state, bucket));

  if (urgent) {
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', urgent: true, reason: 'urgent override' };
  }
  if (quiet) {
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now), reason: 'quiet hours' };
  }
  if (floor !== undefined && request.priority < floor && !reserveDue) {
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now), reason: 'below priority floor' };
  }
  if (state.interruptionsLastHour >= interruptCap) {
    if (state.glanceUsed < glanceCap) {
      return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', visibility: 'listed', ...windowRef(frame, request, now), reason: 'interruption cap' };
    }
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now), reason: 'interruption and glance cap' };
  }
  if (state.deepUsed >= deepCap) {
    if (state.glanceUsed < glanceCap) {
      return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', visibility: 'listed', ...windowRef(frame, request, now), reason: 'deep cap' };
    }
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now), reason: 'deep and glance cap' };
  }
  if (judged) {
    if (judged.form === 'defer') {
      return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now), reason: 'judge defer' };
    }
    if (judged.form === 'batch') {
      if (state.glanceUsed >= glanceCap) {
        return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now), reason: 'judge batch but glance cap' };
      }
      return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', visibility: 'listed', ...windowRef(frame, request, now), reason: 'judge batch' };
    }
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', ...activeNowRef(frame, now), reason: 'judge now' };
  }
  if (request.class === 'decide' && request.priority >= 2) {
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', visibility: 'surfaced', ...activeNowRef(frame, now), reason: 'decide with priority>=2' };
  }
  if (request.class === 'signal' && request.priority >= 1) {
    if (state.glanceUsed >= glanceCap) {
      return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now), reason: 'glance cap' };
    }
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', visibility: 'listed', ...windowRef(frame, request, now), reason: 'signal batched' };
  }

  if ((reserveDue || underrepresented(frame, state, bucket)) && state.glanceUsed < glanceCap) {
    return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', visibility: 'listed', ...windowRef(frame, request, now), reason: 'reserve boost' };
  }
  return { ...base, disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', visibility: 'listed', ...windowRef(frame, request, now), reason: 'default defer' };
}
