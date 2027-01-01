import type { AttentionRequest, Form, Frame, LedgerEvent } from './types.js';
import { activeLedgerEvents } from './archive.js';

export type Bucket = 'exception' | 'monitor' | 'investment';

export interface SpendState {
  deepUsed: number;
  glanceUsed: number;
  interruptionsLastHour: number;
  byBucket: Record<Bucket, number>;
  total: number;
}

export function bucketOf(request: AttentionRequest): Bucket {
  if (request.bucket) return request.bucket;
  if (request.class === 'decide' || request.class === 'deadline' || request.priority >= 2 || request.irreversible === true) {
    return 'exception';
  }
  if (request.class === 'outcome' || request.kind === 'status') return 'monitor';
  return 'investment';
}

export function isQuiet(frame: Frame, now: Date): boolean {
  const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][now.getDay()];
  const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  for (const q of frame.quiet ?? []) {
    if (q.days && !q.days.includes('all') && !q.days.includes(day)) continue;
    if (q.start <= q.end) {
      if (hhmm >= q.start && hhmm < q.end) return true;
    } else if (hhmm >= q.start || hhmm < q.end) {
      return true;
    }
  }
  return false;
}

export function priorityFloor(frame: Frame, request: AttentionRequest): number | undefined {
  return frame.priorityRules.find(r => r.class === request.class)?.minPriority;
}

export function isDeliveryForm(value: unknown): value is Form {
  return value === 'now' || value === 'batch' || value === 'defer';
}

export function computeSpend(input: LedgerEvent[], frame: Frame, now: Date): SpendState {
  // Archived deliveries leave active budget/spend counts so they neither display nor block active deliveries.
  const events = activeLedgerEvents(input);
  const day = now.toDateString();
  const hourAgo = now.getTime() - 60 * 60 * 1000;
  const byBucket: Record<Bucket, number> = { exception: 0, monitor: 0, investment: 0 };
  const bucketByRequest = new Map<string, Bucket>();
  for (const e of events) {
    if (e.kind === 'allocation') bucketByRequest.set(e.allocation.requestIds[0], e.allocation.bucket ?? 'exception');
  }

  let deepUsed = 0;
  let glanceUsed = 0;
  let interruptionsLastHour = 0;
  let total = 0;

  for (const e of events) {
    if (e.kind !== 'delivery') continue;
    if (e.form === 'now' && Date.parse(e.at) >= hourAgo) interruptionsLastHour++;
    if (new Date(e.at).toDateString() !== day) continue;
    total++;
    if (e.form === 'now') {
      deepUsed++;
    } else if (e.form === 'batch') {
      glanceUsed++;
    }
    const bucket = bucketByRequest.get(e.requestId) ?? 'exception';
    byBucket[bucket]++;
  }

  return { deepUsed, glanceUsed, interruptionsLastHour, byBucket, total };
}

export function reserveOf(frame: Frame, bucket: Bucket): number | undefined {
  const value = frame.allocation?.reserve?.[bucket];
  return typeof value === 'number' ? value : undefined;
}

export function underrepresented(frame: Frame, spend: SpendState, bucket: Bucket): boolean {
  const reserve = reserveOf(frame, bucket);
  if (reserve === undefined || spend.total === 0) return false;
  return spend.byBucket[bucket] / spend.total < reserve;
}

export interface DeliveryCheck {
  ok: boolean;
  reason?: string;
  spend: SpendState;
}

export function canDeliver(events: LedgerEvent[], frame: Frame, form: Form, now = new Date(), bucket?: Bucket): DeliveryCheck {
  const spend = computeSpend(events, frame, now);
  if (form === 'defer') return { ok: true, spend };
  const reserve = frame.allocation?.reserve?.investment ?? 0;
  if (form === 'batch') {
    const cap = typeof frame.budget?.glancePerDay === 'number' ? frame.budget.glancePerDay : Number.POSITIVE_INFINITY;
    const protectedSlots = bucket && bucket !== 'investment' && Number.isFinite(cap) && reserve > 0 ? Math.ceil(cap * reserve) : 0;
    const effective = cap - protectedSlots;
    if (spend.glanceUsed >= effective) {
      const suffix = protectedSlots > 0 ? '; ' + protectedSlots + ' reserved for investment' : '';
      return { ok: false, reason: 'glance budget exhausted (' + spend.glanceUsed + '/' + effective + suffix + ')', spend };
    }
    return { ok: true, spend };
  }
  const deepCap = typeof frame.budget?.deepPerDay === 'number' ? frame.budget.deepPerDay : Number.POSITIVE_INFINITY;
  const intCap = typeof frame.budget?.interruptionsPerHour === 'number' ? frame.budget.interruptionsPerHour : Number.POSITIVE_INFINITY;
  const protectedDeep = bucket && bucket !== 'investment' && Number.isFinite(deepCap) && reserve > 0 ? Math.ceil(deepCap * reserve) : 0;
  const effectiveDeep = deepCap - protectedDeep;
  if (spend.deepUsed >= effectiveDeep) {
    const suffix = protectedDeep > 0 ? '; ' + protectedDeep + ' reserved for investment' : '';
    return { ok: false, reason: 'deep budget exhausted (' + spend.deepUsed + '/' + effectiveDeep + suffix + ')', spend };
  }
  if (spend.interruptionsLastHour >= intCap) return { ok: false, reason: 'interruption budget exhausted (' + spend.interruptionsLastHour + '/' + intCap + ')', spend };
  return { ok: true, spend };
}
