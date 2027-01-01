/** M10 decision-sufficiency helpers shared by routing, source claims and auto-action gates. Pure reads. */
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot, M10Assessment, M10Sufficiency, RequestIntent } from './types.js';
import { M10_SOURCE_RETURN_CAPABILITY, resolveCapabilityGrant, type CapabilityAvailability } from './capability-grants.js';

export function isDecisionIntent(intent: RequestIntent | undefined): boolean {
  return intent === 'decision' || intent === 'goal_blocked' || intent === 'stalled_task';
}

/** Single decision-shape predicate shared by schema, router and M10 helpers (intent OR class/kind). */
export function isDecisionShaped(judged: JudgeSnapshot | undefined): boolean {
  if (!judged) return false;
  return isDecisionIntent(judged.intent) || judged.class === 'decide' || judged.class === 'deadline' || judged.kind === 'decision';
}

export function trustedJudge(judged: JudgeSnapshot | undefined): boolean {
  return !!judged && judged.origin !== 'rule';
}

export function m10ModeFor(judged: JudgeSnapshot | undefined): M10Sufficiency | 'not_applicable' | 'unassessed' {
  if (!judged) return 'unassessed';
  if (judged.m10) return judged.m10.sufficiency;
  return isDecisionShaped(judged) ? 'unassessed' : 'not_applicable';
}

/** Sources that can carry an M10 return in-band while blocking the action and letting the source continue. */
export function sourceM10FeedbackCapable(request: AttentionRequest | undefined): boolean {
  if (!request) return false;
  const ref = request.sourceRef ?? {};
  if (ref.origin === 'transcript-approval') return false;
  if (ref.hookEventName === 'PermissionRequest') return true; // Claude PermissionRequest deny message
  if (typeof ref.approvalRequestId === 'string' && ref.m10Feedback === true) return true; // DSH approval via updated Hozo plugin
  return false;
}

export type M10SourceReturnBlocker = 'untrusted_judge' | 'not_source_analysis_required' | 'evidence_incomplete' | 'channel_incapable' | 'no_grant';

/** Unified M10 source_return resolution: A_hozo semantic/evidence verdict + source channel capability + Frame capability grant. */
export interface M10SourceReturnResolution {
  eligible: boolean;
  blockedReasons: M10SourceReturnBlocker[];
  /** Trusted Judge judged source_analysis_required with non-empty missing grounds AND impacts. */
  semanticEligible: boolean;
  evidenceComplete: boolean;
  channelCapable: boolean;
  granted: boolean;
  grant: CapabilityAvailability;
}

export function resolveM10SourceReturn(request: AttentionRequest | undefined, frame: Frame | undefined, judged: JudgeSnapshot | undefined): M10SourceReturnResolution {
  const trusted = trustedJudge(judged);
  const mode = m10ModeFor(judged);
  const m10 = judged?.m10;
  const evidenceComplete = trusted && mode === 'source_analysis_required' && !!m10
    && m10.grounds.missing.some(x => x.trim()) && m10.grounds.impacts.some(x => x.trim());
  const blockedReasons: M10SourceReturnBlocker[] = [];
  if (!trusted) blockedReasons.push('untrusted_judge');
  else if (mode !== 'source_analysis_required') blockedReasons.push('not_source_analysis_required');
  else if (!evidenceComplete) blockedReasons.push('evidence_incomplete');
  const channelCapable = sourceM10FeedbackCapable(request);
  if (!channelCapable) blockedReasons.push('channel_incapable');
  const grant = resolveCapabilityGrant(frame, M10_SOURCE_RETURN_CAPABILITY);
  if (!grant.granted) blockedReasons.push('no_grant');
  return {
    eligible: blockedReasons.length === 0,
    blockedReasons,
    semanticEligible: evidenceComplete,
    evidenceComplete,
    channelCapable,
    granted: grant.granted,
    grant,
  };
}

export function m10SourceReturnEligible(request: AttentionRequest, frame: Frame, judged: JudgeSnapshot | undefined): boolean {
  return resolveM10SourceReturn(request, frame, judged).eligible;
}

/** Existing allow/execute authority may act automatically only when M10 grounds are sufficient. */
export function m10AllowsAutoSourceAction(judged: JudgeSnapshot | undefined): boolean {
  if (!trustedJudge(judged) || !judged) return false;
  const m10 = judged.m10;
  if (!isDecisionShaped(judged) || !m10 || m10.sufficiency !== 'sufficient') return false;
  // Defense in depth for direct judgeFn/test snapshots: a "sufficient" verdict with missing grounds,
  // or without analyzed paths and impacts, never grants automatic source action.
  if (m10.grounds.missing.some(x => x.trim())) return false;
  if (!m10.grounds.analyzed.some(x => x.trim()) || !m10.grounds.impacts.some(x => x.trim())) return false;
  return true;
}

export function describeDecision(judged: JudgeSnapshot | undefined): Allocation['decision'] | undefined {
  if (!judged) return undefined;
  if (!judged.intent && !judged.m10) return undefined;
  const mode = m10ModeFor(judged);
  const decisionLike = isDecisionShaped(judged);
  return {
    ...(judged.intent ? { intent: judged.intent } : {}),
    m10Mode: mode,
    ...(judged.m10 ? { assessment: judged.m10 } : {}),
    requiresUserChoice: mode === 'value_tradeoff' || (decisionLike && mode !== 'sufficient'),
  };
}

/** Bounded source-readable M10 feedback: methodology + missing grounds + impacts + do-not-execute (never an allow/execute).
 * Budgets are allocated per required section so long schema-valid missing-grounds lists can never truncate impacts
 * or the do-not-execute directive out of the message. */
export function renderM10SourceReturn(request: AttentionRequest, m10: M10Assessment): string {
  const text = (s: string) => String(s ?? '').trim();
  const header = 'Hozo M10 decision-sufficiency check: grounds are insufficient; this action is denied so you can analyze further before retrying.';
  const methodology = 'Methodology: decide autonomously only after all reasonable paths are analyzed and impacts assessed; if grounds are missing and only the source can provide them, return for further analysis; if at least two reasonable value-laden paths remain, present options, impacts, recommendation and grounds to the user.';
  const directive = 'Do not execute the requested action. Supply the missing analysis/evidence and retry.';
  const MAX = 1400;
  const joinClip = (items: string[], max: number): string => {
    const joined = items.map(text).filter(Boolean).join('; ');
    if (joined.length <= max) return joined;
    return max <= 1 ? '' : joined.slice(0, max - 1) + '…';
  };
  const missingAll = m10.grounds.missing.length ? m10.grounds.missing : [m10.rationale || 'unspecified'];
  const impactsAll = m10.grounds.impacts.length ? m10.grounds.impacts : ['none recorded; analyze and report the impacts before retrying'];
  const missingLabel = 'Missing grounds: ';
  const impactsLabel = 'Impacts assessed: ';
  const fixed = header.length + methodology.length + directive.length + missingLabel.length + impactsLabel.length + 5; // 5 newlines for 5 required lines
  const available = Math.max(120, MAX - fixed);
  const missingText = joinClip(missingAll, Math.max(40, Math.floor(available * 0.55)));
  const impactsText = joinClip(impactsAll, Math.max(40, available - missingText.length));
  const required = [
    header,
    methodology,
    missingLabel + missingText,
    impactsLabel + impactsText,
  ];
  let used = required.reduce((n, line) => n + line.length, 0) + required.length; // lines + newline before directive
  const optional: string[] = [];
  const addOptional = (label: string, value: string, cap = 240) => {
    const room = MAX - (used + 1 + directive.length + 1);
    if (room <= label.length + 20) return;
    const line = label + joinClip([value], Math.min(cap, room - label.length));
    if (!line.trim()) return;
    optional.push(line);
    used += line.length + 1;
  };
  if (m10.grounds.analyzed.length) addOptional('Already analyzed: ', m10.grounds.analyzed.join('; '), 240);
  if (m10.gather?.need.length) addOptional('Information to gather: ', m10.gather.need.join('; '), 240);
  if (m10.rationale) addOptional('Assessment rationale: ', m10.rationale, 240);
  return [...required, ...optional, directive].join('\n');
}
/** Urgent is an A_hozo evidence judgement; deadlines/source waiting are facts, not automatic urgency. */
export function evidenceBackedUrgent(judged: JudgeSnapshot | undefined): string[] | undefined {
  if (!trustedJudge(judged) || !judged) return undefined;
  if (judged.urgency?.immediate !== true) return undefined;
  const evidence = (judged.urgency.evidence ?? []).map(s => String(s).trim()).filter(Boolean);
  return evidence.length > 0 ? evidence : undefined;
}
