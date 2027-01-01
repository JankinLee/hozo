import { decideAllocation } from './autonomy-decision.js';
import type { Allocation, AttentionRequest, Form, Frame, JudgeSnapshot, LedgerEvent, RequestClass, StoredDisposition } from '../core/types.js';

export type ReplayOutcome = 'acted' | 'acted_edited' | 'ignored' | 'deferred' | 'pulled_now' | 'unpulled' | 'resurfaced' | 'answered' | 'none';

export interface ReplayRow {
  requestId: string;
  source: string;
  at: string;
  actual: { disposition: StoredDisposition; form: Form; reason: string };
  replayed: { disposition: StoredDisposition; form: Form; reason: string; cost?: number; valueDensity?: number };
  judge: { class: RequestClass; priority: number; form: Form };
  outcome: ReplayOutcome;
  agreement: { disposition: boolean; form: boolean };
}

export interface ReplaySummary {
  requestsWithAllocation: number;
  replayedWithJudge: number;
  skippedNoJudge: number;
  formAgreement: number;
  dispositionAgreement: number;
  formChanged: number;
  dispositionChanged: number;
  valueCostAdjusted: number;
  judgeFormChanged: number;
  outcomes: Record<ReplayOutcome, number>;
  replayedFormOutcomes: Record<Form, Record<ReplayOutcome, number>>;
  /** Replayed as now, then ignored or deferred: candidate low-value interruption. */
  lowValueNow: number;
  /** Replayed as defer, then pulled now: candidate missed value. */
  pulledFromDefer: number;
  editedActed: number;
}

export interface ReplayReport {
  generatedAt: string;
  frame: { domain: string; version: number };
  rows: ReplayRow[];
  summary: ReplaySummary;
}

function emptyOutcomes(): Record<ReplayOutcome, number> {
  return { acted: 0, acted_edited: 0, ignored: 0, deferred: 0, pulled_now: 0, unpulled: 0, resurfaced: 0, answered: 0, none: 0 };
}

function outcomeAfter(events: LedgerEvent[], requestId: string, afterIndex: number): ReplayOutcome {
  let outcome: ReplayOutcome = 'none';
  for (let i = afterIndex + 1; i < events.length; i++) {
    const event = events[i];
    if (event.kind === 'allocation') {
      if (event.allocation.pulledNow === true && event.allocation.requestIds.includes(requestId)) outcome = 'pulled_now';
    } else if (event.kind === 'acted' && event.requestId === requestId) {
      outcome = event.edited === true ? 'acted_edited' : 'acted';
    } else if ((event.kind === 'ignore' || event.kind === 'defer' || event.kind === 'unpull' || event.kind === 'resurface') && event.requestId === requestId) {
      outcome = event.kind === 'ignore' ? 'ignored' : event.kind === 'defer' ? 'deferred' : event.kind === 'unpull' ? 'unpulled' : 'resurfaced';
    } else if (event.kind === 'resolution' && event.resolution.requestId === requestId && event.resolution.by === 'user') {
      outcome = 'answered';
    }
  }
  return outcome;
}

interface Candidate {
  requestId: string;
  request: AttentionRequest;
  judge: JudgeSnapshot;
  actual: Allocation;
  allocationIndex: number;
  prefixEnd: number;
  at: string;
}

/**
 * Replay the current allocation policy over historical requests. It never writes the ledger or invokes a model:
 * each row uses the judge snapshot that existed before that request's first judged allocation, the ledger prefix
 * from before the request arrived, the current Frame and the current allocation code. Outcomes are later user
 * actions, so the report is evidence for calibrating v/c, not a claim of causality.
 */
export function replayAllocations(input: { events: LedgerEvent[]; frame: Frame; now?: Date }): ReplayReport {
  const events = input.events;
  const requests = new Map<string, AttentionRequest>();
  const firstRequestAt = new Map<string, number>();
  const latestJudge = new Map<string, JudgeSnapshot>();
  const primaries = new Set<string>();
  const candidates = new Map<string, Candidate>();
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event.kind === 'request_received') {
      requests.set(event.request.id, event.request);
      if (!firstRequestAt.has(event.request.id)) firstRequestAt.set(event.request.id, i);
    } else if (event.kind === 'judge') {
      latestJudge.set(event.requestId, event.judged);
    } else if (event.kind === 'allocation') {
      const primary = event.allocation.requestIds[0];
      if (!primary) continue;
      primaries.add(primary);
      if (candidates.has(primary)) continue;
      const judge = latestJudge.get(primary);
      const request = requests.get(primary);
      if (!judge || !request) continue;
      candidates.set(primary, {
        requestId: primary, request, judge, actual: event.allocation,
        allocationIndex: i, prefixEnd: firstRequestAt.get(primary) ?? i, at: event.at,
      });
    }
  }
  const rows: ReplayRow[] = [];
  for (const candidate of candidates.values()) {
    const atMs = Date.parse(candidate.at);
    if (!Number.isFinite(atMs)) continue;
    const replay = decideAllocation({
      request: candidate.request, frame: input.frame, events: events.slice(0, candidate.prefixEnd),
      judged: candidate.judge, now: new Date(atMs), modelReady: true,
    });
    const allocation = replay.allocation;
    rows.push({
      requestId: candidate.requestId, source: candidate.request.source, at: candidate.at,
      actual: { disposition: candidate.actual.disposition, form: candidate.actual.form, reason: candidate.actual.reason },
      replayed: {
        disposition: allocation.disposition, form: allocation.form, reason: allocation.reason,
        ...(allocation.cost !== undefined ? { cost: allocation.cost } : {}),
        ...(allocation.valueDensity !== undefined ? { valueDensity: allocation.valueDensity } : {}),
      },
      judge: { class: candidate.judge.class, priority: candidate.judge.priority, form: candidate.judge.form },
      outcome: outcomeAfter(events, candidate.requestId, candidate.allocationIndex),
      agreement: { disposition: allocation.disposition === candidate.actual.disposition, form: allocation.form === candidate.actual.form },
    });
  }
  const outcomes = emptyOutcomes();
  const replayedFormOutcomes: Record<Form, Record<ReplayOutcome, number>> = { now: emptyOutcomes(), batch: emptyOutcomes(), defer: emptyOutcomes() };
  let formAgreement = 0, dispositionAgreement = 0, formChanged = 0, dispositionChanged = 0;
  let valueCostAdjusted = 0, judgeFormChanged = 0, lowValueNow = 0, pulledFromDefer = 0, editedActed = 0;
  for (const row of rows) {
    outcomes[row.outcome] += 1;
    replayedFormOutcomes[row.replayed.form][row.outcome] += 1;
    if (row.agreement.form) formAgreement++; else formChanged++;
    if (row.agreement.disposition) dispositionAgreement++; else dispositionChanged++;
    if (/value\/cost/.test(row.replayed.reason)) valueCostAdjusted++;
    if (row.judge.form !== row.replayed.form) judgeFormChanged++;
    if (row.replayed.form === 'now' && (row.outcome === 'ignored' || row.outcome === 'deferred')) lowValueNow++;
    if (row.replayed.form === 'defer' && row.outcome === 'pulled_now') pulledFromDefer++;
    if (row.outcome === 'acted_edited') editedActed++;
  }
  return {
    generatedAt: (input.now ?? new Date()).toISOString(),
    frame: { domain: input.frame.domain, version: input.frame.version },
    rows,
    summary: {
      requestsWithAllocation: primaries.size, replayedWithJudge: rows.length,
      skippedNoJudge: primaries.size - rows.length,
      formAgreement, dispositionAgreement, formChanged, dispositionChanged,
      valueCostAdjusted, judgeFormChanged, outcomes, replayedFormOutcomes, lowValueNow, pulledFromDefer, editedActed,
    },
  };
}

export function renderReplayReport(report: ReplayReport): string {
  const s = report.summary;
  const outcomeText = Object.entries(s.outcomes).filter(([, count]) => count > 0).map(([kind, count]) => kind + '=' + count).join(' · ') || 'none';
  const lines = [
    'hozo allocation replay · frame ' + report.frame.domain + '@' + report.frame.version,
    'requests with allocation: ' + s.requestsWithAllocation + ' · replayed with judge: ' + s.replayedWithJudge + ' · skipped(no judge): ' + s.skippedNoJudge,
    'form agreement: ' + s.formAgreement + '/' + s.replayedWithJudge + ' · disposition agreement: ' + s.dispositionAgreement + '/' + s.replayedWithJudge + ' · changed form: ' + s.formChanged + ' · changed disposition: ' + s.dispositionChanged,
    'value/cost adjusted: ' + s.valueCostAdjusted + ' · judge form changed by allocation: ' + s.judgeFormChanged,
    'outcomes: ' + outcomeText,
    'replayed now then ignored/deferred: ' + s.lowValueNow + ' · replayed defer then pulled now: ' + s.pulledFromDefer + ' · edited acts: ' + s.editedActed,
  ];
  for (const row of report.rows) {
    lines.push('- ' + row.requestId + ' · ' + row.actual.disposition + '/' + row.actual.form + ' → ' + row.replayed.disposition + '/' + row.replayed.form + ' · v/c=' + (row.replayed.valueDensity ?? '—') + ' · outcome=' + row.outcome + ' · ' + row.replayed.reason);
  }
  return lines.join('\n');
}
