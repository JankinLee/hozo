import type { Allocation, AttentionRequest, LedgerEvent } from '../core/types.js';
import { resolveDistinction } from '../core/distinction.js';
import { terminalStates, isClosedTerminal } from '../core/terminal-state.js';
import { isLocalYmd } from '../core/surface-state.js';
import { heldState } from './held.js';
import { isDeliverableAccept } from '../core/allocation-semantics.js';
import { activeLedgerEvents } from '../core/archive.js';
import { listDozingCatReviewQueue } from './dozing-cat-library.js';

const DAY = 86_400_000;
const DOZING_CAT_REVIEW_SENTINEL = 'dozing-cat-review';

function ymd(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function lastSentinelAt(events: LedgerEvent[], id: string): number {
  let last = 0;
  const prefix = 'sentinel:' + id + ':';
  for (const e of events) {
    let at = NaN;
    if (e.kind === 'request_received') {
      if (e.request.source === 'sentinel' && e.request.id.startsWith(prefix)) at = Date.parse(e.request.receivedAt ?? e.at);
    } else if (e.kind === 'judge' && String(e.requestId || '').startsWith(prefix)) {
      // A Judge notManaged sentinel never reaches request_received; keep its audit record as the throttle marker.
      at = Date.parse(e.at);
    }
    if (Number.isFinite(at) && at > last) last = at;
  }
  return last;
}

const DISPOSITIONS = new Set(['accept', 'reject', 'return', 'absorb']);
const FORMS = new Set(['now', 'batch', 'defer']);
const VISIBILITIES = new Set(['surfaced', 'listed', 'absorbed']);

function deferredAges(input: LedgerEvent[], now: Date): number[] {
  // Archived requests leave debt counts/sentinels; raw ledger stays for audit.
  const events = activeLedgerEvents(input);
  // Same terminal rule as the surface: an unauthorized a_attn success never closes the obligation.
  const invalidAattn = (e: LedgerEvent): boolean => e.kind === 'resolution' && e.resolution.by === 'a_attn' && e.resolution.status === 'succeeded' && e.resolution.authorization?.allowed !== true;
  const terminal = events.some(invalidAattn) ? terminalStates(events.filter(e => !invalidAattn(e))) : terminalStates(events);
  const byId = new Map<string, any>();
  const requestById = new Map<string, AttentionRequest>();
  const latest = new Map<string, { a: Allocation; index: number }>();
  const latestResolution = new Map<string, any>();
  const lastDeferIndex = new Map<string, number>();
  const lastDefer = new Map<string, { at?: string; until?: string }>();
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.kind === 'request_received') requestById.set(e.request.id, e.request);
    else if (e.kind === 'resolution') latestResolution.set(e.resolution.requestId, e.resolution);
    else if (e.kind === 'distinction') byId.set(e.distinction.id, e.distinction);
    else if (e.kind === 'defer') {
      lastDeferIndex.set(e.requestId, i);
      lastDefer.set(e.requestId, { at: e.at, until: e.until });
    } else if (e.kind === 'allocation') {
      const id = e.allocation.requestIds[0];
      if (!id) continue;
      const previous = latest.get(id);
      if (!previous || (e.allocation.revision ?? 0) >= (previous.a.revision ?? 0)) latest.set(id, { a: e.allocation, index: i });
    }
  }
  const held = heldState(events);
  const ages: number[] = [];
  for (const [id, { a, index }] of latest) {
    if (held.ids.has(id)) continue; // held/legacy-unavailable records are excluded from the surface
    const res = latestResolution.get(id);
    // Authorized a_attn success is handled before terminal state, even if a later user defer exists.
    if (res && res.by === 'a_attn' && res.status === 'succeeded' && res.authorization?.allowed === true) continue;
    const request = requestById.get(id);
    if (!request) continue; // surface puts missing-request records in needsRepair, not debt
    if (!DISPOSITIONS.has(a.disposition) || !FORMS.has(a.form) || !VISIBILITIES.has(a.visibility)) continue;
    if (a.windowDate && !isLocalYmd(a.windowDate)) continue;
    if (!isDeliverableAccept(a)) continue;
    const state = terminal.get(id);
    if (a.form !== 'defer' && state !== 'deferred') continue;
    if (!id || isClosedTerminal(state) || state === 'open') continue;
    // urgent form=defer without a user defer is due/focus on the surface, not paused debt.
    if (state !== 'deferred' && a.urgent) continue;
    if (!resolveDistinction(a, id, byId).ok) continue;
    // Machine errors are technical unless the user explicitly deferred them (deferredByUser wins over technical).
    if (request.kind === 'error' && state !== 'deferred') continue;
    const lastD = lastDefer.get(id);
    const deferIndex = lastDeferIndex.get(id) ?? -1;
    // A Pull now allocation newer than the last defer claims the item back into the current surface.
    if (a.pulledNow && index > deferIndex) continue;
    // A valid promised return time exempts the item from debt while waiting (and due ones auto-return).
    if (state === 'deferred' && lastD?.until && Number.isFinite(Date.parse(lastD.until))) continue;
    // Debt age starts when the item entered this holding state: last user defer for deferred items,
    // allocation decision for Hozo-paused items (which have no user defer).
    const base = state === 'deferred' && lastD?.at ? Date.parse(lastD.at) : Date.parse(a.decidedAt);
    if (!Number.isFinite(base)) continue;
    ages.push(Math.max(0, now.getTime() - base));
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
  const oldest = ages.length ? Math.max(...ages) : null;
  // Any single item older than 3 days must not be hidden behind a young median.
  if (oldest !== null && oldest > 3 * DAY && nowMs - lastSentinelAt(events, 'debt') > DAY) {
    out.push({
      id: 'sentinel:debt:' + ymd(now),
      source: 'sentinel',
      summary: '注意力债：' + ages.length + ' 条延后，最老 ' + (oldest / DAY).toFixed(1) + ' 天' + (med !== null ? '（中位 ' + (med / DAY).toFixed(1) + ' 天）' : ''),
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

  // Dozing-cat cards are generic references, not source requests. When a review date is reached,
  // place one reminder candidate into the normal A_attn flow; never mutate cards or Dozing-cat here.
  // The seven-day throttle matches the maintenance cadence and applies to both received and
  // Judge-notManaged audit events through lastSentinelAt.
  const dueDozingCatCards = listDozingCatReviewQueue(now, 0).filter(item => item.state === 'due');
  if (dueDozingCatCards.length > 0 && nowMs - lastSentinelAt(events, DOZING_CAT_REVIEW_SENTINEL) > 7 * DAY) {
    const earliestReview = dueDozingCatCards.map(item => item.reviewAt).sort()[0];
    out.push({
      id: 'sentinel:' + DOZING_CAT_REVIEW_SENTINEL + ':' + ymd(now),
      source: 'sentinel',
      summary: 'Dozing-cat 复审：' + dueDozingCatCards.length + ' 张卡已到期（最早 ' + earliestReview + '；需人工复核，不自动改卡）',
      class: 'decide',
      priority: 1,
      kind: 'decision',
      bucket: 'investment',
      receivedAt: now.toISOString(),
    });
  }

  return out;
}
