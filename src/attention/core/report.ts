import type { Allocation, AttentionRequest, Frame, LedgerEvent } from './types.js';
import { summarize } from './metrics.js';
import { buildSurfaceContext, classifySurfaceUnit } from './surface-state.js';
import { inferActionRegrets } from './regret-inference.js';
import { isNoAttention } from './allocation-semantics.js';
import { activeLedgerEvents, distinctRequestReceipts } from './archive.js';

export interface ReportDay {
  date: string;
  received: number;
  delivered: number;
  deferred: number;
  surfaced: number;
}

export interface ReportSource { source: string; received: number; delivered: number; }
export interface ReportBucket { bucket: string; accepted: number; delivered: number; }

export interface AttentionReport {
  days: number;
  from: string;
  to: string;
  received: number;
  delivered: number;
  deferred: number;
  absorbed: number;
  pending: number;
  surfaced: number;
  unacted: number;
  medianReentryMinutes: number | null;
  bySource: ReportSource[];
  byBucket: ReportBucket[];
  daily: ReportDay[];
  debt: { count: number; medianAgeDays: number | null };
  regret: { count: number; byType: Record<string, number> };
  escapes: Record<string, number>;
  frame: { domain: string; version: number; reviewDue?: string; overdue: boolean };
}

function ymd(date: Date): string {
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
}

function latestAllocations(events: LedgerEvent[]): Allocation[] {
  const map = new Map<string, Allocation>();
  for (const event of events) {
    if (event.kind !== 'allocation') continue;
    const id = event.allocation.requestIds[0];
    const previous = map.get(id);
    if (!previous || (event.allocation.revision ?? 0) >= (previous.revision ?? 0)) map.set(id, event.allocation);
  }
  return [...map.values()];
}

export function buildReport(inputEvents: LedgerEvent[], frame: Frame, days = 7, now = new Date(), heldIds?: ReadonlySet<string>): AttentionReport {
  // Archived requests leave every current report/count; the raw ledger and Observability keep history.
  const events = activeLedgerEvents(inputEvents);
  const span = Math.min(90, Math.max(1, Number.isFinite(days) ? Math.floor(days) : 7));
  const start = new Date(now);
  start.setDate(start.getDate() - (span - 1));
  start.setHours(0, 0, 0, 0);
  const startMs = start.getTime();
  const endMs = now.getTime();
  const inWindow = (event: LedgerEvent): boolean => {
    const at = Date.parse(event.at);
    return Number.isFinite(at) && at >= startMs && at <= endMs;
  };
  const windowEvents = events.filter(inWindow);
  // Received counts are distinct requests by their original receipt: merge amendments
  // (same request id, appended snapshot) are never new arrivals.
  const windowReceipts = distinctRequestReceipts(events).filter(inWindow);
  const allocations = latestAllocations(events);
  const sourceById = new Map<string, string>();
  const requestById = new Map<string, AttentionRequest>();
  for (const event of events) {
    if (event.kind === 'request_received') {
      sourceById.set(event.request.id, event.request.source);
      requestById.set(event.request.id, event.request);
    }
  }
  const surfaceCtx = buildSurfaceContext(events, frame, now);

  const windowAllocations = allocations.filter(a => {
    const at = Date.parse(a.decidedAt);
    return Number.isFinite(at) && at >= startMs && at <= endMs;
  });
  const received = windowReceipts.length;
  const delivered = windowEvents.filter(e => e.kind === "delivery").length;
  const deferred = windowAllocations.filter(a => a.form === "defer").length;
  const absorbed = windowAllocations.filter(a => isNoAttention(a)).length;
  const surfaced = new Set(windowEvents.filter(e => e.kind === "surfaced").map(e => (e as any).requestId)).size;
  const windowMetrics = summarize(windowEvents);
  const allMetrics = summarize(events);

  const sourceMap = new Map<string, ReportSource>();
  for (const event of windowReceipts) {
    const item = sourceMap.get(event.request.source) ?? { source: event.request.source, received: 0, delivered: 0 };
    item.received += 1;
    sourceMap.set(event.request.source, item);
  }
  for (const event of windowEvents) {
    if (event.kind !== "delivery") continue;
    const source = sourceById.get(event.requestId);
    if (!source) continue;
    const item = sourceMap.get(source) ?? { source, received: 0, delivered: 0 };
    item.delivered += 1;
    sourceMap.set(source, item);
  }

  const bucketMap = new Map<string, ReportBucket>();
  for (const allocation of windowAllocations) {
    const bucket = allocation.bucket ?? "exception";
    const item = bucketMap.get(bucket) ?? { bucket, accepted: 0, delivered: 0 };
    item.accepted += 1;
    bucketMap.set(bucket, item);
  }
  const allocById = new Map<string, Allocation>();
  for (const allocation of allocations) allocById.set(allocation.requestIds[0], allocation);
  for (const event of windowEvents) {
    if (event.kind !== "delivery") continue;
    const allocation = allocById.get(event.requestId);
    if (!allocation) continue;
    const bucket = allocation.bucket ?? "exception";
    const item = bucketMap.get(bucket) ?? { bucket, accepted: 0, delivered: 0 };
    item.delivered += 1;
    bucketMap.set(bucket, item);
  }

  const daysMap = new Map<string, { received: number; delivered: number; deferred: number; surfaced: Set<string> }>();
  for (let i = 0; i < span; i++) {
    const day = new Date(start);
    day.setDate(start.getDate() + i);
    daysMap.set(ymd(day), { received: 0, delivered: 0, deferred: 0, surfaced: new Set() });
  }
  for (const event of windowEvents) {
    const day = daysMap.get(ymd(new Date(event.at)));
    if (!day) continue;
    if (event.kind === "delivery") day.delivered += 1;
    if (event.kind === "surfaced") day.surfaced.add((event as any).requestId);
  }
  for (const event of windowReceipts) {
    const day = daysMap.get(ymd(new Date(event.at)));
    if (day) day.received += 1;
  }
  for (const allocation of windowAllocations) {
    if (allocation.form !== "defer") continue;
    const day = daysMap.get(ymd(new Date(allocation.decidedAt)));
    if (day) day.deferred += 1;
  }
  const daily = [...daysMap.entries()].map(([date, value]) => ({
    date, received: value.received, delivered: value.delivered, deferred: value.deferred, surfaced: value.surfaced.size,
  }));

  // Same positive classifier as the surface: paused by Hozo + explicitly deferred by the user.
  const latestDeferAt = new Map<string, string>();
  for (const e of events) if (e.kind === 'defer') latestDeferAt.set(e.requestId, e.at);
  const debtAllocations = allocations.filter(a => {
    const id = a.requestIds[0];
    if (!id) return false;
    if (heldIds?.has(id)) return false; // held / legacy-unavailable records never enter the surface
    const bucket = classifySurfaceUnit({ id, allocation: a, request: requestById.get(id) }, surfaceCtx).bucket;
    return bucket === 'pausedByHozo' || bucket === 'deferredByUser';
  });
  const ages = debtAllocations.map(a => {
    const id = a.requestIds[0];
    const bucket = id ? classifySurfaceUnit({ id, allocation: a, request: requestById.get(id) }, surfaceCtx).bucket : '';
    // Debt age matches the sentinel and UI: user-deferred rows start at the latest defer.
    const base = bucket === 'deferredByUser' && id ? (latestDeferAt.get(id) ?? a.decidedAt) : a.decidedAt;
    return (now.getTime() - Date.parse(base)) / 86400000;
  }).filter(n => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  const medianAgeDays = ages.length > 0 ? ages[Math.floor(ages.length / 2)] : null;
  const reviewDue = typeof frame.raw.reviewDue === "string" ? frame.raw.reviewDue : undefined;
  const regretByType: Record<string, number> = {};
  for (const event of windowEvents) if (event.kind === 'regret') regretByType[event.regret.type] = (regretByType[event.regret.type] ?? 0) + 1;
  for (const r of inferActionRegrets(events)) if (inWindow({ kind: 'ignore', at: r.at, requestId: r.requestId } as LedgerEvent)) regretByType[r.type] = (regretByType[r.type] ?? 0) + 1;
  const escapes: Record<string, number> = {};
  for (const event of windowEvents) if (event.kind === 'escapes') for (const hit of event.hits) escapes[hit.type] = (escapes[hit.type] ?? 0) + 1;
  const regretCount = Object.values(regretByType).reduce((sum, value) => sum + value, 0);

  return {
    days: span,
    from: start.toISOString(),
    to: now.toISOString(),
    received,
    delivered,
    deferred,
    absorbed,
    pending: allMetrics.pending,
    surfaced,
    unacted: windowMetrics.unacted,
    medianReentryMinutes: windowMetrics.medianReentryMinutes,
    bySource: [...sourceMap.values()].sort((a, b) => b.received - a.received || b.delivered - a.delivered),
    byBucket: [...bucketMap.values()].sort((a, b) => b.accepted - a.accepted || b.delivered - a.delivered),
    daily,
    debt: { count: debtAllocations.length, medianAgeDays },
    regret: { count: regretCount, byType: regretByType },
    escapes,
    frame: { domain: frame.domain, version: frame.version, reviewDue, overdue: !!reviewDue && Date.parse(reviewDue) < now.getTime() },
  };
}

export function renderReport(report: AttentionReport): string {
  const lines: string[] = [];
  lines.push("hozo report · " + report.days + " days");
  lines.push("period " + report.from + " -> " + report.to);
  lines.push("received " + report.received + " · delivered " + report.delivered + " · deferred " + report.deferred + " · no-attention " + report.absorbed + " · pending " + report.pending);
  lines.push("surfaced " + report.surfaced + " · unacted " + report.unacted + " · median reentry " + (report.medianReentryMinutes === null ? "n/a" : report.medianReentryMinutes.toFixed(1) + "m"));
  lines.push("by source: " + (report.bySource.length ? report.bySource.map(s => s.source + " " + s.received + "/" + s.delivered).join(" · ") : "none"));
  lines.push("by bucket: " + (report.byBucket.length ? report.byBucket.map(b => b.bucket + " " + b.accepted + "/" + b.delivered).join(" · ") : "none"));
  lines.push("");
  lines.push("date        received delivered deferred surfaced");
  for (const day of report.daily) {
    lines.push(day.date.padEnd(12) + String(day.received).padEnd(9) + String(day.delivered).padEnd(10) + String(day.deferred).padEnd(9) + day.surfaced);
  }
  lines.push("");
  lines.push("debt: " + report.debt.count + " item(s) · median age " + (report.debt.medianAgeDays === null ? "n/a" : report.debt.medianAgeDays.toFixed(1) + "d"));
  lines.push("regret: " + report.regret.count + " · " + (Object.keys(report.regret.byType).length ? Object.keys(report.regret.byType).map(k => k + " " + report.regret.byType[k]).join(" · ") : "none"));
  lines.push("escapes: " + (Object.keys(report.escapes).length ? Object.keys(report.escapes).map(k => k + ' ' + report.escapes[k]).join(' · ') : 'none'));
  lines.push("frame " + report.frame.domain + "@" + report.frame.version + (report.frame.reviewDue ? " · review " + (report.frame.overdue ? "OVERDUE " : "due ") + report.frame.reviewDue : ""));
  return lines.join("\n");
}
