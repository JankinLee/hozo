// Hozo Observability (N5 Phase A) — a read-only, range-filtered view over the existing
// ledger, judge spans, usage log and trace files. No writes, no new schema, no Phase B telemetry.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { Allocation, AttentionRequest, JudgeSnapshot, LedgerEvent, PreparedAction } from '../core/types.js';
import { readJudgeSpanFile, summarizeJudgeSpans, type JudgeSpan, type JudgeSummary } from '../infrastructure/spans.js';
import { hasPrice } from '../../usage/tracker.js';
import { tracesDir, usagePath } from '../infrastructure/home.js';
import type { Ledger } from '../infrastructure/ledger.js';
import { inspectMemoryFiles, type MemoryFileCalibration } from './memory-calibration.js';
import { reasonLabel, reasonLabelEn } from './reason-label.js';
import { originalRequestReceipts } from '../core/archive.js';

export type ObsRangeId = 'today' | '24h' | '7d' | '30d' | 'all';
export const OBS_RANGE_IDS: ObsRangeId[] = ['today', '24h', '7d', '30d', 'all'];

export function parseObsRange(value: unknown): ObsRangeId {
  return typeof value === 'string' && (OBS_RANGE_IDS as string[]).includes(value) ? value as ObsRangeId : 'today';
}

type BucketUnit = 'hour' | 'day' | 'week' | 'month';

function toTime(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function iso(t: number | null): string | null {
  return t == null ? null : new Date(t).toISOString();
}

function startOfHour(ms: number): number {
  const d = new Date(ms); d.setMinutes(0, 0, 0); return d.getTime();
}
function startOfDay(ms: number): number {
  const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime();
}
function startOfWeek(ms: number): number {
  const d = new Date(startOfDay(ms)); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.getTime();
}
function startOfMonth(ms: number): number {
  const d = new Date(ms); d.setDate(1); d.setHours(0, 0, 0, 0); return d.getTime();
}
function floorToBucket(ms: number, unit: BucketUnit): number {
  if (unit === 'hour') return startOfHour(ms);
  if (unit === 'day') return startOfDay(ms);
  if (unit === 'week') return startOfWeek(ms);
  return startOfMonth(ms);
}
function nextBucket(start: number, unit: BucketUnit): number {
  const d = new Date(start);
  if (unit === 'hour') d.setHours(d.getHours() + 1);
  else if (unit === 'day') d.setDate(d.getDate() + 1);
  else if (unit === 'week') d.setDate(d.getDate() + 7);
  else d.setMonth(d.getMonth() + 1);
  return d.getTime();
}
function makeBucketStarts(fromMs: number, toMs: number, unit: BucketUnit): number[] {
  const out: number[] = [];
  let cur = floorToBucket(fromMs, unit);
  let guard = 0;
  while (cur <= toMs && guard < 600) { out.push(cur); cur = nextBucket(cur, unit); guard++; }
  return out;
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
}

function countKeys(values: string[]): Array<{ key: string; count: number }> {
  const map = new Map<string, number>();
  for (const v of values) map.set(v, (map.get(v) ?? 0) + 1);
  return [...map.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

export interface ObsUsageRecord {
  ts: number;
  model: string;
  cost: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ObsUsageFile {
  records: ObsUsageRecord[];
  lines: number;
  badLines: number;
  firstTs: number | null;
  lastTs: number | null;
}

export function readObsUsageFile(path = usagePath()): ObsUsageFile {
  if (!existsSync(path)) return { records: [], lines: 0, badLines: 0, firstTs: null, lastTs: null };
  let raw = '';
  try { raw = readFileSync(path, 'utf8'); } catch { return { records: [], lines: 0, badLines: 0, firstTs: null, lastTs: null }; }
  const lines = raw.split('\n').filter(line => line.trim().length > 0);
  const records: ObsUsageRecord[] = [];
  let badLines = 0;
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.ts !== 'number' || typeof parsed.model !== 'string') { badLines++; continue; }
      records.push({
        ts: parsed.ts,
        model: parsed.model,
        cost: Number(parsed.cost) || 0,
        inputTokens: Number(parsed.inputTokens) || 0,
        outputTokens: Number(parsed.outputTokens) || 0,
        cacheReadTokens: Number(parsed.cacheReadTokens) || 0,
        cacheWriteTokens: Number(parsed.cacheWriteTokens) || 0,
      });
    } catch { badLines++; }
  }
  const ts = records.map(r => r.ts).filter(Number.isFinite);
  return { records, lines: lines.length, badLines, firstTs: ts.length ? Math.min(...ts) : null, lastTs: ts.length ? Math.max(...ts) : null };
}

export interface ObsCoverage {
  ledger: { lines: number; parsed: number; badLines: number; firstAt: string | null; lastAt: string | null };
  spans: { lines: number; parsed: number; badLines: number; firstAt: string | null; lastAt: string | null };
  usage: { lines: number; parsed: number; badLines: number; firstTs: number | null; lastTs: number | null };
  traces: { count: number };
  firstRecordAt: string | null;
  lastRecordAt: string | null;
}

export interface ObservabilityBuildInput {
  events: LedgerEvent[];
  spans: JudgeSpan[];
  usage: ObsUsageRecord[];
  coverage: ObsCoverage;
  range: ObsRangeId;
  now?: Date;
  /** Read-only memory-dir stats supplied by loadObservabilityPayload (not part of the pure builder). */
  memoryFiles?: MemoryFileCalibration | null;
}

export interface ObsRouteDecision {
  requestId: string;
  at: string;
  summary: string;
  source: string;
  disposition: string;
  form: string;
  bucket: string | null;
  priority: number;
  visibility: string | null;
  reason: string;
  reasonLabel: string;
  reasonLabelEn: string;
  revision: number;
  windowId: string | null;
  windowDate: string | null;
  policyRef: string | null;
  cutRef: string | null;
  urgent: boolean;
  pulledNow: boolean;
  judged: { classification: string; priority: number; form: string; rationale: string } | null;
  span: { at: string; engine: string; provider: string; modelId: string; latencyMs: number; cost: number; costKnown: boolean; classification: string; form: string; error: string | null; errorKind: string | null; stopReason?: string | null; runtimeTraceId?: string | null; runtimeStopReason?: string | null; runtimeError?: string | null } | null;
  surfacedAt: string | null;
  deliveredAt: string | null;
  actedAt: string | null;
}

export interface ObsRequestRow {
  id: string;
  at: string;
  summary: string;
  source: string;
  class: string;
  priority: number;
  allocation: { at: string; disposition: string; form: string; bucket: string | null; visibility: string | null; reason: string; reasonLabel: string; reasonLabelEn: string; revision: number; windowId: string | null; windowDate: string | null; priority: number; urgent: boolean; pulledNow: boolean } | null;
  mergedInto: string | null;
  judge: { classification: string; priority: number; form: string; rationale: string } | null;
  span: { at: string; engine: string; provider: string; modelId: string; latencyMs: number; inputTokens: number; outputTokens: number; cost: number; costKnown: boolean; classification: string; form: string; error: string | null; errorKind: string | null; fallback: string | null; traceId: string | null; stopReason?: string | null; runtimeTraceId?: string | null; runtimeStopReason?: string | null; runtimeError?: string | null; runtimeInputTokens?: number | null; runtimeOutputTokens?: number | null } | null;
  prepared: { at: string; kind: string; engine: string } | null;
  surfacedAt: string | null;
  deliveredAt: string | null;
  actedAt: string | null;
  deferredAt: string | null;
  deliveryBlockedAt: string | null;
  traceId: string | null;
  archived: { at: string; scope: string; reason: string; actor: string; archiveId?: string } | null;
}

export interface ObsPrepareItem {
  requestId: string;
  at: string;
  kind: string;
  engine: string;
  content: string;
  policyRef: string | null;
  pack: unknown;
  transform: unknown;
  autonomy: unknown;
  summary: string;
}

function lastBy<T>(items: T[], key: (item: T) => string | null | undefined): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items) { const k = key(item); if (k) map.set(k, item); }
  return map;
}

function eventRequestId(e: LedgerEvent): string | null {
  if ('requestId' in e && typeof (e as any).requestId === 'string') return (e as any).requestId;
  if (e.kind === 'request_received') return e.request.id;
  if (e.kind === 'allocation') return e.allocation.requestIds[0] ?? null;
  if (e.kind === 'distinction') return e.distinction.requestId;
  if (e.kind === 'merge') return e.into;
  return null;
}

function eventAt(e: LedgerEvent): string | null {
  return typeof (e as any).at === 'string' ? (e as any).at : null;
}

/** Build the read-only observability payload from already-read inputs. Pure apart from Date. */
export function buildObservabilityPayload(input: ObservabilityBuildInput) {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const rangeId = parseObsRange(input.range);
  const { events, spans, usage, coverage } = input;

  const eventTimes = events.map(e => toTime((e as any).at)).filter((t): t is number => t != null);
  const spanTimes = spans.map(s => toTime(s.at)).filter((t): t is number => t != null);
  const usageTimes = usage.map(u => u.ts).filter(Number.isFinite);
  const allTimes = [...eventTimes, ...spanTimes, ...usageTimes];
  const earliest = allTimes.length ? Math.min(...allTimes) : null;

  let fromMs: number | null;
  let unit: BucketUnit;
  if (rangeId === 'today') { const d = new Date(nowMs); d.setHours(0, 0, 0, 0); fromMs = d.getTime(); unit = 'hour'; }
  else if (rangeId === '24h') { fromMs = nowMs - 24 * 3600_000; unit = 'hour'; }
  else if (rangeId === '7d') { fromMs = nowMs - 7 * 24 * 3600_000; unit = 'day'; }
  else if (rangeId === '30d') { fromMs = nowMs - 30 * 24 * 3600_000; unit = 'day'; }
  else {
    fromMs = null;
    const span = earliest != null ? Math.max(0, nowMs - earliest) : 0;
    if (span <= 48 * 3600_000) unit = 'hour';
    else if (span <= 90 * 24 * 3600_000) unit = 'day';
    else if (span <= 3 * 365 * 24 * 3600_000) unit = 'week';
    else unit = 'month';
  }
  const within = (t: number | null): boolean => {
    if (rangeId === 'all') return t == null || t <= nowMs;
    return t != null && Number.isFinite(t) && t <= nowMs && t >= (fromMs as number);
  };
  const bucketBase = rangeId === 'all' ? (earliest ?? nowMs) : (fromMs as number);
  const spanForBuckets = Math.max(0, nowMs - bucketBase);
  const estimated: Record<BucketUnit, number> = { hour: 3600_000, day: 86400_000, week: 604800_000, month: 30 * 86400_000 };
  let unitIndex = (['hour', 'day', 'week', 'month'] as BucketUnit[]).indexOf(unit);
  while (unitIndex < 3 && spanForBuckets / estimated[unit] > 400) { unitIndex++; unit = (['hour', 'day', 'week', 'month'] as BucketUnit[])[unitIndex]; }
  const starts = makeBucketStarts(bucketBase, nowMs, unit);

  // Merge amendments (same-id snapshots appended after a merge) are active-view updates, not receipts.
  const originalReceipts = originalRequestReceipts(events);
  const originalReceiptSet = new Set(originalReceipts);

  const evIn = events.filter(e => within(toTime(eventAt(e))));
  const spansIn = spans.filter(s => within(toTime(s.at)));
  const usageIn = usage.filter(u => within(Number.isFinite(u.ts) ? u.ts : null));
  const rangeTimes = [
    ...evIn.map(e => toTime(eventAt(e))).filter((x): x is number => x != null),
    ...spansIn.map(s => toTime(s.at)).filter((x): x is number => x != null),
    ...usageIn.map(u => u.ts).filter(Number.isFinite),
  ];
  const firstInRangeMs = rangeTimes.length ? Math.min(...rangeTimes) : null;

  // ---- activity buckets + KPI ----
  interface BucketState { from: number; to: number; received: number; judged: number; prepared: number; delivered: number; cost: number; unknownCost: number; spans: number; unrecorded: boolean; }
  const bucketMap = new Map<number, BucketState>();
  starts.forEach((s, i) => {
    const to = i + 1 < starts.length ? starts[i + 1] : Math.min(nextBucket(s, unit), nowMs);
    bucketMap.set(s, { from: s, to, received: 0, judged: 0, prepared: 0, delivered: 0, cost: 0, unknownCost: 0, spans: 0, unrecorded: firstInRangeMs != null && to <= firstInRangeMs });
  });
  const bucketFor = (t: number | null): BucketState | null => {
    if (!bucketMap.size) return null;
    const key = floorToBucket(t == null ? bucketBase : t, unit);
    return bucketMap.get(key) ?? null;
  };
  for (const e of evIn) {
    const b = bucketFor(toTime(eventAt(e)) ?? null); if (!b) continue;
    if (e.kind === 'request_received') { if (originalReceiptSet.has(e)) b.received++; }
    else if (e.kind === 'judge') b.judged++;
    else if (e.kind === 'prepared') b.prepared++;
    else if (e.kind === 'delivery') b.delivered++;
  }
  for (const s of spansIn) {
    const b = bucketFor(toTime(s.at)); if (!b) continue;
    b.spans++;
    if (s.costKnown !== false) b.cost += Number(s.cost) || 0; else b.unknownCost++;
  }
  const buckets = [...bucketMap.values()].map(b => ({ from: iso(b.from), to: iso(b.to), received: b.received, judged: b.judged, prepared: b.prepared, delivered: b.delivered, cost: b.cost, unknownCost: b.unknownCost, spans: b.spans, unrecorded: b.unrecorded }));

  const receivedEvents = originalReceipts.filter(e => within(toTime(eventAt(e))));
  const receivedSet = new Set(receivedEvents.map(e => e.request.id));
  const judgedSet = new Set((evIn.filter(e => e.kind === 'judge') as Array<Extract<LedgerEvent, { kind: 'judge' }>>).map(e => e.requestId));
  const preparedEvents = evIn.filter(e => e.kind === 'prepared') as Array<Extract<LedgerEvent, { kind: 'prepared' }>>;
  const preparedSet = new Set(preparedEvents.map(e => e.requestId));
  const deliveryEvents = evIn.filter(e => e.kind === 'delivery') as Array<Extract<LedgerEvent, { kind: 'delivery' }>>;
  const deliveredSet = new Set(deliveryEvents.map(e => e.requestId));
  const actedSet = new Set((evIn.filter(e => e.kind === 'acted') as Array<Extract<LedgerEvent, { kind: 'acted' }>>).map(e => e.requestId));
  const surfacedSet = new Set((evIn.filter(e => e.kind === 'surfaced') as Array<Extract<LedgerEvent, { kind: 'surfaced' }>>).map(e => e.requestId));

  // latest allocation per request (same grouping as core/metrics: primary requestIds[0], max revision, later event wins ties)
  const latestAllocations = (evs: LedgerEvent[]): Map<string, Allocation> => {
    const m = new Map<string, Allocation>();
    for (const e of evs) {
      if (e.kind !== 'allocation') continue;
      const id = e.allocation.requestIds[0];
      const prev = m.get(id);
      if (!prev || (e.allocation.revision ?? 0) >= (prev.revision ?? 0)) m.set(id, e.allocation);
    }
    return m;
  };
  const latestInRange = latestAllocations(evIn);
  const dispositions = countKeys([...latestInRange.values()].map(a => a.disposition));
  const forms = countKeys([...latestInRange.values()].map(a => a.form));
  const bucketCounts = countKeys([...latestInRange.values()].map(a => a.bucket ?? 'exception'));

  const usageSum = usageIn.reduce((acc, u) => {
    acc.records++;
    acc.inputTokens += u.inputTokens; acc.outputTokens += u.outputTokens;
    acc.cacheReadTokens += u.cacheReadTokens; acc.cacheWriteTokens += u.cacheWriteTokens;
    if (hasPrice(u.model)) acc.cost += Number(u.cost) || 0; else acc.unpriced++;
    return acc;
  }, { records: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, unpriced: 0 });

  const judgeSummary: JudgeSummary = summarizeJudgeSpans(spansIn);

  const recentSeeds: Array<{ at: string; kind: string; requestId: string | null; text: string }> = [];
  for (const e of evIn) {
    const at = eventAt(e); if (!at) continue;
    const rid = eventRequestId(e);
    let text = e.kind;
    let kind: string = e.kind;
    if (e.kind === 'request_received') text = (originalReceiptSet.has(e) ? '收到 · ' : '来源快照更新 · ') + String(e.request.summary ?? '').slice(0, 80);
    else if (e.kind === 'allocation') text = e.allocation.disposition + '/' + e.allocation.form + ' · ' + (e.allocation.reason ?? '—');
    else if (e.kind === 'judge') text = 'judge ' + e.judged.class + '/' + e.judged.form;
    else if (e.kind === 'prepared') { text = 'prepared ' + e.prepared.kind + ' · ' + (e.prepared.engine ?? 'template'); kind = 'prepared'; }
    else if (e.kind === 'delivery') text = 'delivery ' + e.form;
    else if (e.kind === 'delivery_blocked') text = 'delivery blocked · ' + String(e.reason ?? '').slice(0, 60);
    else if (e.kind === 'acted') text = 'acted ' + e.form;
    else if (e.kind === 'defer') text = 'defer' + (e.reason ? ' · ' + e.reason : '');
    else if (e.kind === 'surfaced') text = 'surfaced';
    else if (e.kind === 'resolution') text = 'resolution ' + e.resolution.status + (e.resolution.verb ? ' · ' + e.resolution.verb : '');
    else if (e.kind === 'merge') text = 'merge → ' + e.into;
    else if (e.kind === 'policy_hit') text = 'policy ' + e.policyId;
    else if (e.kind === 'escapes') text = 'escapes · ' + e.hits.map(h => h.type).join(' · ');
    recentSeeds.push({ at, kind, requestId: rid, text });
  }
  for (const s of spansIn) {
    recentSeeds.push({
      at: s.at, kind: 'judge-span', requestId: s.requestId,
      text: 'span ' + s.engine + ' · ' + s.classification + '/' + s.form + ' · ' + s.latencyMs + 'ms · ' + (s.costKnown === false ? '成本未知' : '$' + (Number(s.cost) || 0).toFixed(5)),
    });
  }
  recentSeeds.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  const recent = recentSeeds.slice(0, 8);

  // ---- routing lookups over the whole ledger ----
  const reqById = new Map<string, AttentionRequest>();
  for (const e of events) if (e.kind === 'request_received') reqById.set(e.request.id, e.request);
  const lastJudgeByReq = new Map<string, JudgeSnapshot>();
  for (const e of events) if (e.kind === 'judge') lastJudgeByReq.set(e.requestId, e.judged);
  const lastSpanByReq = new Map<string, JudgeSpan>();
  for (const s of spans) lastSpanByReq.set(s.requestId, s);
  const firstAt = (kind: LedgerEvent['kind']): Map<string, string> => {
    const m = new Map<string, string>();
    for (const e of events) {
      if (e.kind !== kind) continue;
      const rid = (e as any).requestId as string | undefined;
      if (rid && !m.has(rid) && typeof (e as any).at === 'string') m.set(rid, (e as any).at);
    }
    return m;
  };
  const firstSurfacedByReq = firstAt('surfaced');
  const firstDeliveryByReq = firstAt('delivery');
  const firstActedByReq = firstAt('acted');
  const firstDeferredByReq: Map<string, string> = new Map();
  const lastDeliveryBlockedByReq: Map<string, string> = new Map();
  for (const e of events) {
    if (e.kind === 'defer' && !firstDeferredByReq.has(e.requestId)) firstDeferredByReq.set(e.requestId, e.at);
    if (e.kind === 'delivery_blocked') lastDeliveryBlockedByReq.set(e.requestId, e.at);
  }
  const decisionFrom = (id: string, a: Allocation): ObsRouteDecision => {
    const r = reqById.get(id);
    const j = lastJudgeByReq.get(id);
    const sp = lastSpanByReq.get(id);
    return {
      requestId: id, at: a.decidedAt ?? (a.revision != null ? nowIso : nowIso), summary: r?.summary ?? '', source: r?.source ?? '',
      disposition: a.disposition, form: a.form, bucket: a.bucket ?? null, priority: a.priority,
      visibility: a.visibility ?? null, reason: a.reason ?? '', reasonLabel: reasonLabel(a.reason), reasonLabelEn: reasonLabelEn(a.reason), revision: a.revision ?? 1,
      windowId: a.windowId ?? null, windowDate: a.windowDate ?? null,
      policyRef: a.policyRef ?? null, cutRef: a.cutRef ?? null, urgent: a.urgent === true, pulledNow: a.pulledNow === true,
      judged: j ? { classification: j.class, priority: j.priority, form: j.form, rationale: String(j.rationale ?? '').slice(0, 240) } : null,
      span: sp ? { at: sp.at, engine: sp.engine, provider: sp.provider, modelId: sp.modelId, latencyMs: sp.latencyMs, cost: Number(sp.cost) || 0, costKnown: sp.costKnown !== false, classification: sp.classification, form: sp.form, error: sp.error ?? null, errorKind: sp.errorKind ?? null, stopReason: sp.stopReason ?? null, runtimeTraceId: sp.runtimeTraceId ?? null, runtimeStopReason: sp.runtimeStopReason ?? null, runtimeError: sp.runtimeError ?? null } : null,
      surfacedAt: firstSurfacedByReq.get(id) ?? null,
      deliveredAt: firstDeliveryByReq.get(id) ?? null,
      actedAt: firstActedByReq.get(id) ?? null,
    };
  };
  const decisions = [...latestInRange.entries()].map(([id, a]) => ({ id, a }))
    .sort((x, y) => (Date.parse(y.a.decidedAt ?? '') || 0) - (Date.parse(x.a.decidedAt ?? '') || 0))
    .map(({ id, a }) => decisionFrom(id, a));
  const reasons = countKeys([...latestInRange.values()].map(a => a.reason || '—'));
  const counters = {
    received: receivedSet.size,
    allocationEvents: evIn.filter(e => e.kind === 'allocation').length,
    revisedRequests: [...latestInRange.values()].filter(a => (a.revision ?? 1) > 1).length,
    judgeFallbacks: spansIn.filter(s => Boolean(s.fallback)).length,
    deliveryBlocked: evIn.filter(e => e.kind === 'delivery_blocked').length,
    judgeErrors: spansIn.filter(s => Boolean(s.error)).length,
  };

  // ---- judge buckets ----
  const judgeBucketMap = new Map<number, { latencies: number[]; cost: number; unknownCost: number; errors: number; n: number }>();
  starts.forEach(s => judgeBucketMap.set(s, { latencies: [], cost: 0, unknownCost: 0, errors: 0, n: 0 }));
  for (const s of spansIn) {
    const t = toTime(s.at); if (t == null) continue;
    const b = judgeBucketMap.get(floorToBucket(t, unit)); if (!b) continue;
    b.n++; b.latencies.push(Number(s.latencyMs) || 0);
    if (s.error) b.errors++;
    if (s.costKnown !== false) b.cost += Number(s.cost) || 0; else b.unknownCost++;
  }
  const judgeBuckets = [...judgeBucketMap.entries()].map(([s, b], i) => ({
    from: iso(s), to: i + 1 < starts.length ? iso(starts[i + 1]) : iso(Math.min(nextBucket(s, unit), nowMs)),
    n: b.n, p50: percentile(b.latencies, 0.5), p95: percentile(b.latencies, 0.95), cost: b.cost, unknownCost: b.unknownCost, errors: b.errors,
    unrecorded: firstInRangeMs != null && (i + 1 < starts.length ? starts[i + 1] : nextBucket(s, unit)) <= firstInRangeMs,
  }));

  // ---- prepare ----
  const preparedSorted = preparedEvents.slice().sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  const prepFrom = (e: Extract<LedgerEvent, { kind: 'prepared' }>): ObsPrepareItem => {
    const p: PreparedAction = e.prepared;
    return {
      requestId: e.requestId, at: (p.createdAt || e.at) ?? nowIso,
      kind: p.kind || 'unknown', engine: p.engine ?? 'template',
      content: String(p.content ?? '').slice(0, 500),
      policyRef: p.policyRef ?? null,
      pack: p.pack ?? null,
      transform: p.transform ?? null,
      autonomy: p.autonomy ?? null,
      summary: reqById.get(e.requestId)?.summary ?? '',
    };
  };
  const prepAllFull = preparedSorted.map(prepFrom);
  const latestPrepared = new Map<string, Extract<LedgerEvent, { kind: 'prepared' }>>();
  for (const e of evIn) if (e.kind === 'prepared') latestPrepared.set(e.requestId, e);
  const prepItemsFull = [...latestPrepared.values()].map(prepFrom).sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  const allPreparedEvents = evIn.filter(e => e.kind === 'prepared') as Array<Extract<LedgerEvent, { kind: 'prepared' }>>;

  // ---- requests ----
  const latestRequestById = new Map<string, AttentionRequest>();
  for (const e of events) if (e.kind === 'request_received') latestRequestById.set(e.request.id, e.request);
  const firstOriginalReceipt = new Map<string, Extract<LedgerEvent, { kind: 'request_received' }>>();
  for (const e of originalReceipts) if (!firstOriginalReceipt.has(e.request.id)) firstOriginalReceipt.set(e.request.id, e);
  const allocByAny = new Map<string, Allocation>();
  for (const e of events) {
    if (e.kind !== 'allocation') continue;
    for (const id of e.allocation.requestIds ?? []) {
      const prev = allocByAny.get(id);
      if (!prev || (e.allocation.revision ?? 0) >= (prev.revision ?? 0)) allocByAny.set(id, e.allocation);
    }
  }
  const lastPreparedByReq = new Map<string, Extract<LedgerEvent, { kind: 'prepared' }>>();
  for (const e of events) if (e.kind === 'prepared') lastPreparedByReq.set(e.requestId, e);
  const archiveByReq = new Map<string, { at: string; scope: string; reason: string; actor: string; archiveId?: string }>();
  for (const e of events) {
    if (e.kind === 'archive') {
      for (const id of e.requestIds) if (!archiveByReq.has(id)) archiveByReq.set(id, { at: e.at, scope: e.scope, reason: e.reason, actor: e.actor, ...(e.archiveId ? { archiveId: e.archiveId } : {}) });
    } else if (e.kind === 'held_archive') {
      if (!archiveByReq.has(e.requestId)) archiveByReq.set(e.requestId, { at: e.at, scope: 'request', reason: 'legacy_held_archive', actor: 'user' });
    }
  }
  const rows: ObsRequestRow[] = [];
  for (const [id, receipt] of firstOriginalReceipt) {
    if (!within(toTime(eventAt(receipt)))) continue;
    const request = latestRequestById.get(id) ?? receipt.request;
    const a = allocByAny.get(id) ?? null;
    const j = lastJudgeByReq.get(id) ?? null;
    const sp = lastSpanByReq.get(id) ?? null;
    const pr = lastPreparedByReq.get(id) ?? null;
    rows.push({
      id, at: eventAt(receipt) ?? nowIso, summary: request.summary ?? '', source: request.source ?? '', class: request.class ?? '', priority: request.priority ?? 0,
      allocation: a ? { at: a.decidedAt ?? '', disposition: a.disposition, form: a.form, bucket: a.bucket ?? null, visibility: a.visibility ?? null, reason: a.reason ?? '', reasonLabel: reasonLabel(a.reason), reasonLabelEn: reasonLabelEn(a.reason), revision: a.revision ?? 1, windowId: a.windowId ?? null, windowDate: a.windowDate ?? null, priority: a.priority, urgent: a.urgent === true, pulledNow: a.pulledNow === true } : null,
      mergedInto: a && a.requestIds[0] !== id ? a.requestIds[0] : null,
      judge: j ? { classification: j.class, priority: j.priority, form: j.form, rationale: String(j.rationale ?? '').slice(0, 240) } : null,
      span: sp ? { at: sp.at, engine: sp.engine, provider: sp.provider, modelId: sp.modelId, latencyMs: sp.latencyMs, inputTokens: sp.inputTokens, outputTokens: sp.outputTokens, cost: Number(sp.cost) || 0, costKnown: sp.costKnown !== false, classification: sp.classification, form: sp.form, error: sp.error ?? null, errorKind: sp.errorKind ?? null, fallback: sp.fallback ?? null, traceId: sp.traceId ?? null, stopReason: sp.stopReason ?? null, runtimeTraceId: sp.runtimeTraceId ?? null, runtimeStopReason: sp.runtimeStopReason ?? null, runtimeError: sp.runtimeError ?? null, runtimeInputTokens: sp.runtimeInputTokens ?? null, runtimeOutputTokens: sp.runtimeOutputTokens ?? null } : null,
      prepared: pr ? { at: (pr.prepared.createdAt || pr.at) ?? '', kind: pr.prepared.kind, engine: pr.prepared.engine ?? 'template' } : null,
      surfacedAt: firstSurfacedByReq.get(id) ?? null,
      deliveredAt: firstDeliveryByReq.get(id) ?? null,
      actedAt: firstActedByReq.get(id) ?? null,
      deferredAt: firstDeferredByReq.get(id) ?? null,
      deliveryBlockedAt: lastDeliveryBlockedByReq.get(id) ?? null,
      traceId: sp?.traceId ?? null,
      archived: archiveByReq.get(id) ?? null,
    });
  }
  rows.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  const requestItems = rows.slice(0, 200);

  const hasActivity = evIn.length > 0 || spansIn.length > 0 || usageIn.length > 0;
  const ledgerEventCount = evIn.length;
  const ledgerReceived = receivedEvents.length;
  const history = {
    received: new Set(events.filter(e => e.kind === 'request_received').map(e => (e as Extract<LedgerEvent, { kind: 'request_received' }>).request.id)).size,
    judged: new Set(events.filter(e => e.kind === 'judge').map(e => (e as Extract<LedgerEvent, { kind: 'judge' }>).requestId)).size,
    prepared: new Set(events.filter(e => e.kind === 'prepared').map(e => (e as Extract<LedgerEvent, { kind: 'prepared' }>).requestId)).size,
    delivered: new Set(events.filter(e => e.kind === 'delivery').map(e => (e as Extract<LedgerEvent, { kind: 'delivery' }>).requestId)).size,
    allocationEvents: events.filter(e => e.kind === 'allocation').length,
    judgeSpans: spans.length,
    judgeEvents: events.filter(e => e.kind === 'judge').length,
    preparedEvents: events.filter(e => e.kind === 'prepared').length,
    ledgerEvents: events.length,
    usageRecords: usage.length,
  };
  const memoryExposureEvents = evIn.filter((e): e is Extract<LedgerEvent, { kind: 'memory_exposure' }> => e.kind === 'memory_exposure');
  const memoryOpEvents = evIn.filter((e): e is Extract<LedgerEvent, { kind: 'memory_op' }> => e.kind === 'memory_op');
  const memoryExposureByStage: Record<string, number> = {};
  const memoryExposedIds = new Set<string>();
  const memoryExposureRequests = new Set<string>();
  for (const event of memoryExposureEvents) {
    memoryExposureByStage[event.stage] = (memoryExposureByStage[event.stage] ?? 0) + 1;
    for (const id of event.memoryIds) memoryExposedIds.add(id);
    memoryExposureRequests.add(event.requestId);
  }
  const memoryOpsByOp: Record<string, number> = {};
  const memoryOpFailuresByCode: Record<string, number> = {};
  let memoryOpsOk = 0;
  let memoryOpsMutating = 0;
  for (const event of memoryOpEvents) {
    memoryOpsByOp[event.op] = (memoryOpsByOp[event.op] ?? 0) + 1;
    if (event.ok) memoryOpsOk++;
    else { const code = event.code ?? 'error'; memoryOpFailuresByCode[code] = (memoryOpFailuresByCode[code] ?? 0) + 1; }
    if (event.mutating) memoryOpsMutating++;
  }
  const memoryExposureRecent = [...memoryExposureEvents]
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))
    .slice(0, 20)
    .map(event => ({ at: event.at, requestId: event.requestId, stage: event.stage, memoryIds: event.memoryIds }));
  const memoryOpRecent = [...memoryOpEvents]
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))
    .slice(0, 30)
    .map(event => ({ at: event.at, requestId: event.requestId, stage: event.stage ?? null, op: event.op, ok: event.ok, mutating: event.mutating, filename: event.filename ?? null, code: event.code ?? null }));
  const PREPARE_PAYLOAD_LIMIT = 200;
  const prepItems = prepItemsFull.slice(0, PREPARE_PAYLOAD_LIMIT);
  const prepAll = prepAllFull.slice(0, PREPARE_PAYLOAD_LIMIT);

  return {
    generatedAt: nowIso,
    range: {
      id: rangeId, from: fromMs != null ? iso(fromMs) : iso(earliest), to: nowIso,
      bucket: unit, bucketMs: estimated[unit],
    },
    coverage,
    history,
    overview: {
      hasActivity,
      received: receivedSet.size, receivedEvents: ledgerReceived,
      judged: judgedSet.size, judgedEvents: evIn.filter(e => e.kind === 'judge').length,
      prepared: preparedSet.size, preparedEvents: preparedEvents.length,
      delivered: deliveredSet.size, deliveryEvents: deliveryEvents.length,
      acted: actedSet.size, surfaced: surfacedSet.size,
      judgeCost: judgeSummary.knownCost, judgeUnknownCost: judgeSummary.unknownCost,
      spans: spansIn.length,
      buckets,
      dispositions, forms, bucketCounts,
      usage: usageSum,
      recent,
    },
    routing: {
      latest: decisions[0] ?? null,
      decisions: decisions.slice(0, 15),
      latestAllocations: latestInRange.size,
      reasons,
      reasonLabels: Object.fromEntries(reasons.map(r => [r.key, { zh: reasonLabel(r.key), en: reasonLabelEn(r.key) }])),
      counters,
    },
    judge: {
      summary: judgeSummary,
      spans: [...spansIn].sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)).slice(0, 100),
      total: spansIn.length,
      ledgerJudgeEvents: evIn.filter(e => e.kind === 'judge').length,
      buckets: judgeBuckets,
      allSpans: spans.length,
    },
    prepare: {
      requests: latestPrepared.size, events: allPreparedEvents.length,
      items: prepItems, all: prepAll,
      itemsLimited: prepItemsFull.length > PREPARE_PAYLOAD_LIMIT,
      allLimited: prepAllFull.length > PREPARE_PAYLOAD_LIMIT,
      latestEngines: countKeys([...latestPrepared.values()].map(e => e.prepared.engine ?? 'template')),
      eventEngines: countKeys(allPreparedEvents.map(e => e.prepared.engine ?? 'template')),
      latestKinds: countKeys([...latestPrepared.values()].map(e => e.prepared.kind ?? 'unknown')),
      eventKinds: countKeys(allPreparedEvents.map(e => e.prepared.kind ?? 'unknown')),
      source: 'ledger:prepared',
    },
    memory: {
      exposures: {
        total: memoryExposureEvents.length,
        byStage: memoryExposureByStage,
        uniqueMemoryIds: memoryExposedIds.size,
        requests: memoryExposureRequests.size,
        recent: memoryExposureRecent,
      },
      ops: {
        total: memoryOpEvents.length,
        ok: memoryOpsOk,
        failed: memoryOpEvents.length - memoryOpsOk,
        mutating: memoryOpsMutating,
        byOp: memoryOpsByOp,
        failuresByCode: memoryOpFailuresByCode,
        recent: memoryOpRecent,
      },
      files: input.memoryFiles ?? null,
      source: 'ledger:memory_exposure + ledger:memory_op + read-only memory dir scan',
    },
    requests: { total: rows.length, items: requestItems },
    ledgerEventCount,
  };
}

function traceFileCount(): number {
  try { return readdirSync(tracesDir()).filter(n => n.endsWith('.jsonl')).length; } catch { return 0; }
}

function readLedgerLineCount(path: string): number {
  try { return readFileSync(path, 'utf8').split('\n').filter(l => l.trim().length > 0).length; } catch { return 0; }
}

/** Read all existing sources and build the payload used by GET /api/observability. */
export function loadObservabilityPayload(ledger: Ledger, range: ObsRangeId, now = new Date()) {
  const events = ledger.all();
  const badLedgerLines = ledger.warnings.length;
  const ledgerLines = readLedgerLineCount(ledger.filePath);
  const spanFile = readJudgeSpanFile();
  const usageFile = readObsUsageFile();
  const eventTimes = events.map(e => toTime((e as any).at)).filter((t): t is number => t != null);
  const spanTimes = spanFile.spans.map(s => toTime(s.at)).filter((t): t is number => t != null);
  const usageTimes = usageFile.records.map(u => u.ts).filter(Number.isFinite);
  const allTimes = [...eventTimes, ...spanTimes, ...usageTimes];
  const firstRecordAt = allTimes.length ? iso(Math.min(...allTimes)) : null;
  const lastRecordAt = allTimes.length ? iso(Math.max(...allTimes)) : null;
  const coverage: ObsCoverage = {
    ledger: {
      lines: ledgerLines, parsed: events.length, badLines: badLedgerLines,
      firstAt: eventTimes.length ? iso(Math.min(...eventTimes)) : null,
      lastAt: eventTimes.length ? iso(Math.max(...eventTimes)) : null,
    },
    spans: { lines: spanFile.lines, parsed: spanFile.spans.length, badLines: spanFile.badLines, firstAt: spanFile.firstAt, lastAt: spanFile.lastAt },
    usage: { lines: usageFile.lines, parsed: usageFile.records.length, badLines: usageFile.badLines, firstTs: usageFile.firstTs, lastTs: usageFile.lastTs },
    traces: { count: traceFileCount() },
    firstRecordAt, lastRecordAt,
  };
  let memoryFiles: MemoryFileCalibration | null = null;
  try { memoryFiles = inspectMemoryFiles(ledger.filePath, now, { contentLint: false }); } catch { memoryFiles = null; }
  return buildObservabilityPayload({ events, spans: spanFile.spans, usage: usageFile.records, coverage, range, now, memoryFiles });
}

// ---- safe trace metadata reader (no path from the caller ever becomes a path directly) ----
const MAX_TRACE_BYTES = 4 * 1024 * 1024;

export interface ObsTraceStep {
  step: number | null;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  tools: string[];
  raw?: { system?: string; messages?: unknown; outputText?: string };
}

export interface ObsTraceData {
  traceId: string;
  sessionId: string;
  model: string;
  startedAt: string | null;
  status: string;
  durationMs: number | null;
  stepCount: number;
  steps: ObsTraceStep[];
  failures: Array<{ step: number | null; attempt: number | null; error: string }>;
  error: string | null;
  rawIncluded: boolean;
}

export type ObsTraceRead = { ok: true; data: ObsTraceData } | { ok: false; status: 400 | 404 | 413; error: string };

export function readObservabilityTrace(traceId: string, opts: { raw?: boolean } = {}): ObsTraceRead {
  if (typeof traceId !== 'string' || traceId.length === 0 || traceId.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(traceId)) {
    return { ok: false, status: 400, error: 'invalid traceId' };
  }
  const dir = tracesDir();
  let files: string[];
  try { files = readdirSync(dir); } catch { return { ok: false, status: 404, error: 'trace not found' }; }
  const name = traceId + '.jsonl';
  if (!files.includes(name)) return { ok: false, status: 404, error: 'trace not found' };
  const dirResolved = resolve(dir);
  const target = resolve(dirResolved, name);
  if (!target.startsWith(dirResolved + sep)) return { ok: false, status: 400, error: 'invalid trace path' };
  try { if (statSync(target).size > MAX_TRACE_BYTES) return { ok: false, status: 413, error: 'trace too large' }; } catch { return { ok: false, status: 404, error: 'trace not found' }; }
  let raw = '';
  try { raw = readFileSync(target, 'utf8'); } catch { return { ok: false, status: 404, error: 'trace not found' }; }
  let sessionId = '', model = '', startedAt: string | null = null, status = 'incomplete', durationMs: number | null = null, traceError: string | null = null;
  const stepMap = new Map<number, ObsTraceStep>();
  const failures: Array<{ step: number | null; attempt: number | null; error: string }> = [];
  const stepFor = (n: number): ObsTraceStep => {
    let s = stepMap.get(n);
    if (!s) {
      s = { step: n, durationMs: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, tools: [] };
      if (opts.raw) s.raw = {};
      stepMap.set(n, s);
    }
    return s;
  };
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let ev: any;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'trace_started') {
      sessionId = String(ev.sessionId ?? ''); model = String(ev.model ?? '');
      startedAt = typeof ev.timestamp === 'string' ? ev.timestamp : null;
    } else if (ev.type === 'trace_finished') {
      status = String(ev.status ?? 'completed');
      durationMs = Number.isFinite(Number(ev.durationMs)) ? Number(ev.durationMs) : null;
      if (ev.error) traceError = String(ev.error).slice(0, 500);
    } else if (ev.type === 'step_started') {
      const s = stepFor(Number(ev.step) || 0);
      if (opts.raw) {
        s.raw!.system = String(ev.context?.system ?? '').slice(0, 20000);
        s.raw!.messages = ev.context?.messages ?? null;
      }
    } else if (ev.type === 'step_completed') {
      const s = stepFor(Number(ev.step) || 0);
      s.durationMs = Number.isFinite(Number(ev.durationMs)) ? Number(ev.durationMs) : null;
      if (ev.usage && typeof ev.usage === 'object') {
        s.inputTokens = Number(ev.usage.inputTokens) || 0;
        s.outputTokens = Number(ev.usage.outputTokens) || 0;
        s.cacheReadTokens = Number(ev.usage.cacheReadTokens) || 0;
        s.cacheWriteTokens = Number(ev.usage.cacheWriteTokens) || 0;
      }
      const names = new Set<string>();
      const parts = Array.isArray(ev.output?.messages) ? ev.output.messages : [];
      for (const m of parts as any[]) {
        if (!Array.isArray(m?.content)) continue;
        for (const p of m.content) if (p?.type === 'tool-call' && p.toolName) names.add(String(p.toolName));
      }
      s.tools = [...names];
      if (opts.raw) s.raw!.outputText = String(ev.output?.text ?? '').slice(0, 20000);
    } else if (ev.type === 'step_attempt_failed') {
      failures.push({ step: ev.step == null ? null : Number(ev.step), attempt: ev.attempt == null ? null : Number(ev.attempt), error: String(ev.error ?? '').slice(0, 500) });
    }
  }
  const steps = [...stepMap.values()].sort((a, b) => (a.step ?? 0) - (b.step ?? 0));
  return {
    ok: true,
    data: { traceId, sessionId, model, startedAt, status, durationMs, stepCount: steps.length, steps, failures, error: traceError, rawIncluded: !!opts.raw },
  };
}

export function listObsTraceIds(): string[] {
  try { return readdirSync(tracesDir()).filter(n => n.endsWith('.jsonl')).map(n => n.slice(0, -'.jsonl'.length)); } catch { return []; }
}
