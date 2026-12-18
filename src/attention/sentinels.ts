import type { Allocation, AttentionRequest, LedgerEvent } from './core/types.js';
import { resolveDistinction } from './core/distinction.js';
import { terminalStates, isClosedTerminal } from './core/terminal-state.js';

const DAY = 86_400_000;

function ymd(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function lastSentinelAt(events: LedgerEvent[], id: string): number {
  let last = 0;
  for (const e of events) {
    if (e.kind !== 'request_received') continue;
    if (e.request.source !== 'sentinel') continue;
    if (!e.request.id.startsWith('sentinel:' + id + ':')) continue;
    const at = Date.parse(e.request.receivedAt ?? e.at);
    if (Number.isFinite(at) && at > last) last = at;
  }
  return last;
}

function deferredAges(events: LedgerEvent[], now: Date): number[] {
  const terminal = terminalStates(events);
  const byId = new Map<string, any>();
  const latest = new Map<string, Allocation>();
  for (const e of events) {
    if (e.kind === 'distinction') byId.set(e.distinction.id, e.distinction);
    if (e.kind !== 'allocation') continue;
    const id = e.allocation.requestIds[0];
    if (!id) continue;
    const previous = latest.get(id);
    if (!previous || (e.allocation.revision ?? 0) >= (previous.revision ?? 0)) latest.set(id, e.allocation);
  }
  const ages: number[] = [];
  for (const [id, a] of latest) {
    if (a.disposition !== 'accept') continue;
    const state = terminal.get(id);
    if (a.form !== 'defer' && state !== 'deferred') continue;
    if (!id || isClosedTerminal(state) || state === 'open') continue;
    if (!resolveDistinction(a, id, byId).ok) continue;
    const at = Date.parse(a.decidedAt);
    if (!Number.isFinite(at)) continue;
    ages.push(Math.max(0, now.getTime() - at));
  }
  return ages;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export function dueSentinels(events: LedgerEvent[], now = new Date()): AttentionRequest[] {
  const out: AttentionRequest[] = [];
  const nowMs = now.getTime();

  const ages = deferredAges(events, now);
  const med = median(ages);
  if (med !== null && med > 3 * DAY && nowMs - lastSentinelAt(events, 'debt') > DAY) {
    out.push({
      id: 'sentinel:debt:' + ymd(now),
      source: 'sentinel',
      summary: '注意力债：' + ages.length + ' 条延后，中位年龄 ' + (med / DAY).toFixed(1) + ' 天',
      class: 'signal',
      priority: 1,
      kind: 'status',
      bucket: 'investment',
      receivedAt: now.toISOString(),
    });
  }

  const day = now.getDay();
  const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  const reviewDue = (day === 5 && hhmm >= '16:00') || day === 6 || day === 0;
  if (reviewDue && nowMs - lastSentinelAt(events, 'asset-review') > 7 * DAY) {
    out.push({
      id: 'sentinel:asset-review:' + ymd(now),
      source: 'sentinel',
      summary: '周复盘：资产审计（新增 / 升迁 / 废弃）',
      class: 'decide',
      priority: 1,
      kind: 'decision',
      bucket: 'investment',
      receivedAt: now.toISOString(),
    });
  }

  return out;
}
