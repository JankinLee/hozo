import type { Allocation, AttentionRequest, Distinction, Frame, JudgeSnapshot, LedgerEvent } from './types.js';

export interface DistinctionBuildOptions {
  judge?: JudgeSnapshot;
  judgeRef?: string;
}

export function buildDistinction(
  request: AttentionRequest,
  frame: Frame,
  allocation: Allocation,
  basis: 'rule' | 'llm' | 'human' = 'rule',
  opts: DistinctionBuildOptions = {},
): Distinction {
  const revision = allocation.revision ?? 1;
  const frameRef = frame.domain + '@' + frame.version;
  const goal = Array.isArray(frame.goal) ? frame.goal[0] : undefined;
  const goalId = goal && typeof goal === 'object' ? String((goal as Record<string, unknown>).id ?? '') : '';
  const clip = (values: string[], max = 4): string[] => values.slice(0, max);
  const cutR = {
    inside: ['source=' + request.source, 'class=' + request.class, 'kind=' + (request.kind ?? 'unknown'), 'priority=' + request.priority],
    outside: [] as string[],
    withheld: [] as string[],
    basis: ['request', basis],
    refs: ['request:' + request.id, ...(request.evidenceRefs ?? []).slice(0, 4)],
  };
  const cutI = {
    inside: ['id=' + request.id, ...(allocation.mergedFrom.length ? ['mergedFrom=' + allocation.mergedFrom.join(',')] : []), ...(allocation.priorRefs.length ? ['priorRefs=' + allocation.priorRefs.join(',')] : [])],
    outside: [] as string[],
    withheld: [] as string[],
    basis: ['normalize', 'merge'],
    refs: ['allocation:rev' + revision, ...allocation.mergedFrom.map(id => 'mergedFrom:' + id)],
  };
  const judgeInside = opts.judge ? ['judgeClass=' + opts.judge.class, 'judgeForm=' + opts.judge.form, 'judgePriority=' + opts.judge.priority, 'judgeRationale=' + String(opts.judge.rationale ?? '').slice(0, 160)] : [];
  const boundaryInside = opts.judge?.boundary ? ['judgeBoundary=' + opts.judge.boundary + (opts.judge.boundaryItem ? ':' + String(opts.judge.boundaryItem).slice(0, 120) : '')] : [];
  const contextSections = opts.judge?.context?.sections ?? [];
  const contextInside = contextSections.map(s => 'context:' + s.id + '=' + s.chars + '/' + s.budget + ':hash=' + s.hash);
  const contextWithheld = contextSections.filter(s => s.truncated).map(s => 'context:' + s.id + ':omitted=' + s.omittedChars + ':hash=' + s.hash);
  const cutJ = {
    inside: ['class=' + request.class, 'disposition=' + allocation.disposition, 'form=' + allocation.form, 'bucket=' + (allocation.bucket ?? 'exception'), 'priority=' + allocation.priority, ...judgeInside, ...boundaryInside, ...contextInside],
    outside: allocation.form === 'now' ? [] : ['form=now'],
    withheld: contextWithheld,
    basis: opts.judge ? ['allocation', allocation.reason, 'judge'] : ['allocation', allocation.reason],
    refs: ['allocation:rev' + revision, ...(opts.judgeRef ? [opts.judgeRef] : [])],
  };
  const cutH = {
    inside: ['frame=' + frameRef, 'goal=' + (goalId || 'none'), 'windows=' + frame.windows.map(w => w.id).join(',')],
    outside: clip([...frame.never.map(v => 'never:' + v), ...frame.outOfScope.map(v => 'outOfScope:' + v)]),
    withheld: [] as string[],
    basis: ['frame:human'],
    refs: ['frame:' + frameRef],
  };
  return {
    id: 'cut:' + request.id + ':' + revision,
    requestId: request.id,
    at: allocation.decidedAt,
    cut: 'allocation',
    frameRef,
    inside: cutJ.inside,
    outside: cutJ.outside,
    assumptions: request.grounds ? ['grounds provided'] : ['no grounds'],
    withheld: cutJ.withheld,
    basis,
    judge: opts.judge,
    cutR,
    cutI,
    cutJ,
    cutH,
  };
}

export function attachDistinction(
  request: AttentionRequest,
  frame: Frame,
  allocation: Allocation,
  basis: 'rule' | 'llm' | 'human' = 'rule',
  opts: DistinctionBuildOptions = {},
): Distinction {
  const distinction = buildDistinction(request, frame, allocation, basis, opts);
  allocation.cutRef = distinction.id;
  return distinction;
}

export interface CutResolution {
  ok: boolean;
  distinction?: Distinction;
  error?: string;
}

export function resolveDistinction(allocation: Allocation, requestId: string, byId: Map<string, Distinction>): CutResolution {
  if (!allocation.cutRef) return { ok: false, error: 'missing cutRef' };
  const d = byId.get(allocation.cutRef);
  if (!d) return { ok: false, error: 'missing distinction ' + allocation.cutRef };
  if (d.id !== allocation.cutRef) return { ok: false, error: 'cutRef mismatch' };
  if (d.requestId !== requestId) return { ok: false, error: 'request mismatch' };
  const revision = allocation.revision ?? 1;
  if (d.id !== 'cut:' + d.requestId + ':' + revision) return { ok: false, error: 'stale revision' };
  for (const key of ['cutR', 'cutI', 'cutJ', 'cutH'] as const) {
    const cut = d[key];
    if (!cut || !Array.isArray(cut.inside) || !Array.isArray(cut.outside) || !Array.isArray(cut.withheld) || !Array.isArray(cut.basis)) return { ok: false, error: 'incomplete ' + key };
  }
  return { ok: true, distinction: d };
}

export function cutCardNote(distinction: Distinction): string {
  const cutJ = distinction.cutJ;
  if (!cutJ) return '';
  return '【cut】' + cutJ.inside.join(' · ') + (cutJ.withheld.length ? ' · withheld=' + cutJ.withheld.join(' · ') : '');
}

export function cutIntegrityIssues(events: LedgerEvent[]): Array<{ requestId: string; error: string }> {
  const byId = new Map<string, Distinction>();
  const latest = new Map<string, Allocation>();
  for (const e of events) {
    if (e.kind === 'distinction') byId.set(e.distinction.id, e.distinction);
    if (e.kind === 'allocation') {
      const id = e.allocation.requestIds[0];
      const prev = latest.get(id);
      if (!prev || (e.allocation.revision ?? 0) >= (prev.revision ?? 0)) latest.set(id, e.allocation);
    }
  }
  const issues: Array<{ requestId: string; error: string }> = [];
  for (const [id, a] of latest) {
    const r = resolveDistinction(a, id, byId);
    if (!r.ok) issues.push({ requestId: id, error: r.error ?? 'unknown cut error' });
  }
  return issues;
}
