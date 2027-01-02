import { createHash } from 'node:crypto';
import type { AttentionOption, AttentionRequest, JudgeSnapshot, LedgerEvent } from '../core/types.js';
import { normalizeSourceOptions } from '../core/source-options.js';

/** Where the offered decision choices came from. */
export type DecisionChoiceOrigin = 'source' | 'hozo.m10';

export interface DecisionChoice extends AttentionOption {
  /** Hozo recommends this path (recommendation only; the user still decides). */
  recommended?: boolean;
}

export interface DecisionChoiceSet {
  origin: DecisionChoiceOrigin;
  options: DecisionChoice[];
}

/** Latest Judge verdict for one request (a rejudge supersedes earlier paths). */
export function latestJudgeFor(events: LedgerEvent[], requestId: string): JudgeSnapshot | undefined {
  let latest: JudgeSnapshot | undefined;
  for (const e of events) {
    if (e.kind === 'judge' && e.requestId === requestId) latest = e.judged;
  }
  return latest;
}

function m10OptionId(index: number, label: string, impact: string, grounds: string[], recommended: boolean): string {
  const digest = createHash('sha256')
    .update([label, impact, ...grounds, recommended ? '1' : '0'].join('\n'))
    .digest('hex')
    .slice(0, 10);
  return 'hozo-m10-' + (index + 1) + '-' + digest;
}

/**
 * Choices that can be returned to the requester:
 * 1. Explicit source-provided options win (the source knows how to interpret them).
 * 2. Otherwise a value_tradeoff Judge verdict with >=2 M10 paths becomes selectable
 *    A_hozo choices. The content-addressed id makes a stale click fail closed if the
 *    latest Judge changed the paths.
 */
export function decisionChoicesFor(request: AttentionRequest, judge?: JudgeSnapshot): DecisionChoiceSet | undefined {
  const sourceOptions = normalizeSourceOptions(request.options);
  if (sourceOptions && sourceOptions.length > 0) return { origin: 'source', options: sourceOptions };
  const m10 = judge?.m10;
  if (!m10 || m10.sufficiency !== 'value_tradeoff') return undefined;
  const paths = m10.paths ?? [];
  if (paths.length < 2 || paths.length > 6) return undefined;
  const options: DecisionChoice[] = [];
  for (let index = 0; index < paths.length; index++) {
    const path = paths[index];
    if (!path || typeof path !== 'object') continue;
    const label = String(path.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const impact = String(path.impact ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
    if (!label || !impact) continue;
    const grounds = Array.isArray(path.grounds)
      ? path.grounds.map(g => String(g ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)).filter(Boolean)
      : [];
    const recommended = path.recommended === true;
    options.push({
      id: m10OptionId(index, label, impact, grounds, recommended),
      label,
      description: impact,
      recommended,
    });
  }
  return options.length >= 2 ? { origin: 'hozo.m10', options } : undefined;
}
