import type { AttentionRequest, Frame, LedgerEvent } from '../core/types.js';
import { deriveMemories, memoryQueryText, recallForRequest, type RecallQueryOptions } from './autonomy-memory.js';
import { attentionMemoryStore, composeMemoryIndexBlock } from './file-memory.js';
import { MEMORY_LIMITS } from '../../memory/store.js';

export interface MemoryCalibrationVariant {
  id: string;
  query: 'summary' | 'full';
  summaryWeight: number;
  boosts: boolean;
  limit: number;
}

/** Query variants compared by the offline calibration. summary = pre-P0 behavior (summary only). */
export const MEMORY_CALIBRATION_VARIANTS: MemoryCalibrationVariant[] = [
  { id: 'summary', query: 'summary', summaryWeight: 1, boosts: true, limit: 3 },
  { id: 'full-w1', query: 'full', summaryWeight: 1, boosts: true, limit: 3 },
  { id: 'full-w2', query: 'full', summaryWeight: 2, boosts: true, limit: 3 },
  { id: 'full-noboost', query: 'full', summaryWeight: 2, boosts: false, limit: 3 },
  { id: 'full-k5', query: 'full', summaryWeight: 2, boosts: true, limit: 5 },
];
export const DEFAULT_MEMORY_CALIBRATION_VARIANT = 'full-w2';

export type MemoryCalibrationOutcome = 'acted' | 'acted_edited' | 'ignored' | 'deferred' | 'pulled_now' | 'unpulled' | 'resurfaced' | 'answered' | 'none';

function emptyOutcomes(): Record<MemoryCalibrationOutcome, number> {
  return { acted: 0, acted_edited: 0, ignored: 0, deferred: 0, pulled_now: 0, unpulled: 0, resurfaced: 0, answered: 0, none: 0 };
}

function outcomeAfter(events: LedgerEvent[], index: number, requestId: string): MemoryCalibrationOutcome {
  let outcome: MemoryCalibrationOutcome = 'none';
  for (let i = index + 1; i < events.length; i++) {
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

export interface MemoryCalibrationVariantSummary {
  id: string;
  query: 'summary' | 'full';
  summaryWeight: number;
  boosts: boolean;
  limit: number;
  /** Requests with a memory_received record (first arrival only). */
  requests: number;
  /** Requests where at least one timing/prepare memory was active at arrival. */
  requestsWithCandidates: number;
  hits: number;
  hitRate: number;
  uniqueMemoriesHit: number;
  hitOutcomes: Record<MemoryCalibrationOutcome, number>;
  missOutcomes: Record<MemoryCalibrationOutcome, number>;
  avgQueryChars: number;
  /** Average Jaccard overlap of top-N memory ids with the default variant (1 = identical). */
  topOverlapWithDefault: number;
}

export interface MemoryFileCalibration {
  exists: boolean;
  indexBytes: number;
  indexLines: number;
  indexEntries: number;
  topicFiles: number;
  staleTopics: number;
  limits: { indexBytes: number; indexLines: number; topicFiles: number; contentChars: number };
  injectedEntriesAt320: number;
  injectedCharsAt320: number;
  lintIssues: number;
  lintByKind: Record<string, number>;
  /** content = full lint including stale_path checks; metadata = frontmatter/name/index checks only. */
  lintScope: 'content' | 'metadata';
}

export interface MemoryCalibrationReport {
  generatedAt: string;
  frame: { domain: string; version: number } | null;
  requestsEvaluated: number;
  activeMemoriesAtNow: number;
  exposures: { total: number; byStage: Record<string, number>; uniqueMemoryIds: number; requests: number };
  defaultVariant: string;
  variants: MemoryCalibrationVariantSummary[];
  file: MemoryFileCalibration | null;
}

function jaccard(a: string[], b: string[]): number {
  const left = new Set(a);
  const right = new Set(b);
  if (left.size === 0 && right.size === 0) return 1;
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection++;
  const union = left.size + right.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

function variantRecallOptions(variant: MemoryCalibrationVariant): RecallQueryOptions {
  return variant.query === 'summary'
    ? { includeRequestFields: false, summaryWeight: variant.summaryWeight, maxChars: 500, boosts: variant.boosts }
    : { includeRequestFields: true, summaryWeight: variant.summaryWeight, boosts: variant.boosts };
}

export function inspectMemoryFiles(ledgerPath: string, now: Date = new Date(), options: { contentLint?: boolean } = {}): MemoryFileCalibration {
  const contentLint = options.contentLint !== false;
  const store = attentionMemoryStore(ledgerPath);
  const raw = store.readIndexIfExists();
  // Observability passes contentLint:false: frontmatter metadata only (no full body reads/path lint).
  const entries = contentLint ? store.listIfExists() : store.listMetaIfExists();
  const stats = store.indexStats(now, entries, raw);
  const reports = store.lint(now, entries, raw);
  const block = composeMemoryIndexBlock(raw, entries, 320, now);
  const byKind: Record<string, number> = {};
  for (const report of reports) for (const issue of report.issues) byKind[issue.kind] = (byKind[issue.kind] ?? 0) + 1;
  return {
    exists: stats.exists,
    indexBytes: stats.bytes,
    indexLines: stats.lines,
    indexEntries: stats.entries,
    topicFiles: stats.topicFiles,
    staleTopics: stats.stale,
    limits: { indexBytes: MEMORY_LIMITS.indexBytes, indexLines: MEMORY_LIMITS.indexLines, topicFiles: MEMORY_LIMITS.topicFiles, contentChars: MEMORY_LIMITS.contentChars },
    injectedEntriesAt320: block ? block.split('\n').filter(line => line.startsWith('- ')).length : 0,
    injectedCharsAt320: block ? block.length : 0,
    lintIssues: reports.reduce((sum, report) => sum + report.issues.length, 0),
    lintByKind: byKind,
    lintScope: contentLint ? 'content' : 'metadata',
  };
}

/**
 * Offline memory-recall calibration. Pure read: no model calls, no ledger writes. For each first arrival it
 * derives memories from the ledger prefix at that time and replays the current recall under each variant.
 * Later user outcomes are reported as correlation for calibration, not as causal proof.
 */
export function calibrateMemory(input: { events: LedgerEvent[]; frame?: Frame; now?: Date; ledgerPath?: string; variants?: MemoryCalibrationVariant[] }): MemoryCalibrationReport {
  const now = input.now ?? new Date();
  const events = input.events;
  const variants = input.variants && input.variants.length > 0 ? input.variants : MEMORY_CALIBRATION_VARIANTS;
  const baseRows: Array<{ request: AttentionRequest; atMs: number; index: number; date: Date; memories: ReturnType<typeof deriveMemories>; outcome: MemoryCalibrationOutcome }> = [];
  const seen = new Set<string>();
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    if (event.kind !== 'request_received') continue;
    const id = event.request.id;
    if (seen.has(id)) continue;
    seen.add(id);
    const atMs = Date.parse(event.request.receivedAt ?? event.at);
    if (!Number.isFinite(atMs)) continue;
    const date = new Date(atMs);
    const prefix = events.slice(0, index);
    baseRows.push({ request: event.request, atMs, index, date, memories: deriveMemories(prefix, date), outcome: outcomeAfter(events, index, id) });
  }
  const perVariant = new Map<string, Array<{ request: AttentionRequest; hit: boolean; topIds: string[]; outcome: MemoryCalibrationOutcome; queryChars: number }>>();
  for (const variant of variants) {
    const options = variantRecallOptions(variant);
    const rows = baseRows.map(base => {
      const recalled = recallForRequest({ request: base.request, events: events.slice(0, base.index), memories: base.memories, now: base.date, frame: input.frame, limit: variant.limit, query: options });
      return {
        request: base.request,
        hit: recalled.length > 0,
        topIds: recalled.map(memory => memory.id),
        outcome: base.outcome,
        queryChars: memoryQueryText(base.request, options).length,
      };
    });
    perVariant.set(variant.id, rows);
  }
  const defaultVariantId = variants.some(v => v.id === DEFAULT_MEMORY_CALIBRATION_VARIANT) ? DEFAULT_MEMORY_CALIBRATION_VARIANT : variants[0].id;
  const defaultRows = perVariant.get(defaultVariantId) ?? [];
  const summaries: MemoryCalibrationVariantSummary[] = variants.map(variant => {
    const rows = perVariant.get(variant.id) ?? [];
    const hitOutcomes = emptyOutcomes();
    const missOutcomes = emptyOutcomes();
    const idsHit = new Set<string>();
    let queryChars = 0;
    let overlap = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      queryChars += row.queryChars;
      if (row.hit) { (hitOutcomes[row.outcome] ??= 0); hitOutcomes[row.outcome]++; for (const id of row.topIds) idsHit.add(id); }
      else missOutcomes[row.outcome]++;
      overlap += jaccard(row.topIds.slice(0, 3), (defaultRows[i]?.topIds ?? []).slice(0, 3));
    }
    return {
      id: variant.id, query: variant.query, summaryWeight: variant.summaryWeight, boosts: variant.boosts, limit: variant.limit,
      requests: rows.length,
      requestsWithCandidates: baseRows.filter(base => base.memories.some(memory => memory.status === 'active' && memory.topic !== 'autonomy')).length,
      hits: rows.filter(row => row.hit).length,
      hitRate: rows.length === 0 ? 0 : rows.filter(row => row.hit).length / rows.length,
      uniqueMemoriesHit: idsHit.size,
      hitOutcomes, missOutcomes,
      avgQueryChars: rows.length === 0 ? 0 : queryChars / rows.length,
      topOverlapWithDefault: rows.length === 0 ? 1 : overlap / rows.length,
    };
  });
  const exposureEvents = events.filter((event): event is Extract<LedgerEvent, { kind: 'memory_exposure' }> => event.kind === 'memory_exposure');
  const byStage: Record<string, number> = {};
  const exposedIds = new Set<string>();
  const exposureRequests = new Set<string>();
  for (const event of exposureEvents) {
    byStage[event.stage] = (byStage[event.stage] ?? 0) + 1;
    for (const id of event.memoryIds) exposedIds.add(id);
    exposureRequests.add(event.requestId);
  }
  return {
    generatedAt: now.toISOString(),
    frame: input.frame ? { domain: input.frame.domain, version: input.frame.version } : null,
    requestsEvaluated: baseRows.length,
    activeMemoriesAtNow: deriveMemories(events, now).filter(memory => memory.status === 'active').length,
    exposures: { total: exposureEvents.length, byStage, uniqueMemoryIds: exposedIds.size, requests: exposureRequests.size },
    defaultVariant: defaultVariantId,
    variants: summaries,
    file: input.ledgerPath ? inspectMemoryFiles(input.ledgerPath, now) : null,
  };
}

export function renderMemoryCalibrationReport(report: MemoryCalibrationReport): string {
  const lines: string[] = [];
  lines.push('hozo memory calibration · ' + report.requestsEvaluated + ' requests · ' + report.variants.length + ' variants' + (report.frame ? ' · frame ' + report.frame.domain + '@' + report.frame.version : ' · no frame'));
  lines.push('offline replay: no model calls, no ledger writes; hit→outcome is correlation for calibration, not causal proof.');
  lines.push('');
  for (const variant of report.variants) {
    const hit = variant.hitOutcomes;
    const rate = variant.requests === 0 ? 'n/a' : Math.round(variant.hitRate * 100) + '%';
    lines.push((variant.id === report.defaultVariant ? '* ' : '  ') + variant.id + ' (query=' + variant.query + ', summary×' + variant.summaryWeight + ', boosts=' + (variant.boosts ? 'on' : 'off') + ', k=' + variant.limit + ')');
    lines.push('    hits ' + variant.hits + '/' + variant.requests + ' (' + rate + ') · candidates ' + variant.requestsWithCandidates + ' · unique memories ' + variant.uniqueMemoriesHit + ' · avg query chars ' + Math.round(variant.avgQueryChars));
    lines.push('    after hit: acted ' + hit.acted + ' · edited ' + hit.acted_edited + ' · ignored ' + hit.ignored + ' · deferred ' + hit.deferred + ' · pulled now ' + hit.pulled_now + ' · answered ' + hit.answered + ' · none ' + hit.none);
    lines.push('    top-3 overlap vs ' + report.defaultVariant + ': ' + Math.round(variant.topOverlapWithDefault * 100) + '%');
  }
  lines.push('');
  lines.push('historical exposures: ' + report.exposures.total + ' events by ' + (Object.entries(report.exposures.byStage).map(([k, v]) => k + '=' + v).join(' ') || 'none') + ' · unique ids ' + report.exposures.uniqueMemoryIds + ' · requests ' + report.exposures.requests);
  if (report.file) {
    const f = report.file;
    lines.push('file memory: ' + (f.exists ? 'present' : 'absent') + ' · index ' + f.indexLines + '/' + f.limits.indexLines + ' lines · ' + f.indexBytes + '/' + f.limits.indexBytes + ' bytes · topics ' + f.topicFiles + '/' + f.limits.topicFiles + ' · stale ' + f.staleTopics);
    lines.push('  injected at 320 chars: ' + f.injectedEntriesAt320 + ' index entries (' + f.injectedCharsAt320 + ' chars) · lint issues ' + f.lintIssues + (Object.keys(f.lintByKind).length ? ' (' + Object.entries(f.lintByKind).map(([k, v]) => k + '=' + v).join(', ') + ')' : ''));
  }
  return lines.join('\n');
}
