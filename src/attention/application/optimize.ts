import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildReport, type AttentionReport } from '../core/report.js';
import { stateDir } from '../infrastructure/home.js';
import { heldState } from './held.js';
import type { Frame, LedgerEvent } from '../core/types.js';

export interface OptimizationSnapshot {
  capturedAt: string;
  received: number;
  delivered: number;
  deferred: number;
  absorbed: number;
  pending: number;
  surfaced: number;
  unacted: number;
  medianReentryMinutes: number | null;
  debtCount: number;
  regretCount: number;
}

export type OptimizationDelta = Record<keyof Omit<OptimizationSnapshot, 'capturedAt'>, number | null>;

export interface OptimizationRecord {
  id: string;
  createdAt: string;
  rule: string;
  change: string;
  note?: string;
  days: number;
  before: OptimizationSnapshot;
  after?: OptimizationSnapshot;
  delta?: OptimizationDelta;
  verifiedAt?: string;
  status: 'baseline' | 'verified';
}

export function optimizationsDir(): string {
  return join(stateDir(), 'optimizations');
}

function snapshotOf(report: AttentionReport, at: string): OptimizationSnapshot {
  return {
    capturedAt: at,
    received: report.received,
    delivered: report.delivered,
    deferred: report.deferred,
    absorbed: report.absorbed,
    pending: report.pending,
    surfaced: report.surfaced,
    unacted: report.unacted,
    medianReentryMinutes: report.medianReentryMinutes,
    debtCount: report.debt.count,
    regretCount: report.regret.count,
  };
}

function deltaOf(before: OptimizationSnapshot, after: OptimizationSnapshot): OptimizationDelta {
  const keys: Array<keyof Omit<OptimizationSnapshot, 'capturedAt'>> = ['received', 'delivered', 'deferred', 'absorbed', 'pending', 'surfaced', 'unacted', 'medianReentryMinutes', 'debtCount', 'regretCount'];
  const delta = {} as OptimizationDelta;
  for (const key of keys) {
    const a = before[key];
    const b = after[key];
    delta[key] = a === null || b === null ? null : Number((b - a).toFixed(3));
  }
  return delta;
}

function recordPath(id: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('invalid optimization id');
  return join(optimizationsDir(), id + '.json');
}

export function readOptimization(id: string): OptimizationRecord {
  const file = recordPath(id);
  if (!existsSync(file)) throw new Error('optimization not found: ' + id);
  return JSON.parse(readFileSync(file, 'utf8')) as OptimizationRecord;
}

export function listOptimizations(): OptimizationRecord[] {
  if (!existsSync(optimizationsDir())) return [];
  return readdirSync(optimizationsDir()).filter(name => name.endsWith('.json')).map(name => {
    try { return JSON.parse(readFileSync(join(optimizationsDir(), name), 'utf8')) as OptimizationRecord; } catch { return null; }
  }).filter((v): v is OptimizationRecord => Boolean(v)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function startOptimization(input: { events: LedgerEvent[]; frame: Frame; rule: string; change: string; note?: string; days?: number; now?: Date }): OptimizationRecord {
  const at = (input.now ?? new Date()).toISOString();
  const requestedDays = input.days ?? 7;
  if (!Number.isFinite(requestedDays) || requestedDays < 1) throw new Error('days must be a finite number >= 1');
  const days = Math.min(90, Math.floor(requestedDays));
  if (!input.rule.trim() || !input.change.trim()) throw new Error('rule and change are required');
  const report = buildReport(input.events, input.frame, days, input.now ?? new Date(), heldState(input.events).ids);
  const id = 'opt-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex');
  const record: OptimizationRecord = { id, createdAt: at, rule: input.rule.trim(), change: input.change.trim(), note: input.note?.trim() || undefined, days, before: snapshotOf(report, at), status: 'baseline' };
  mkdirSync(optimizationsDir(), { recursive: true });
  writeFileSync(recordPath(id), JSON.stringify(record, null, 2) + '\n', 'utf8');
  return record;
}

export function verifyOptimization(id: string, input: { events: LedgerEvent[]; frame: Frame; now?: Date }): OptimizationRecord {
  const record = readOptimization(id);
  let noteObj: any = {}; try { noteObj = JSON.parse(record.note ?? '{}'); } catch {}
  if (record.rule.startsWith('learning:') || noteObj?.evaluation) throw new Error('learning optimization must be verified with verifyLearningOptimization (fixed evaluation window)');
  const now = input.now ?? new Date();
  const days = record.days;
  if (!Number.isFinite(days) || days < 1) throw new Error('invalid baseline days');
  const report = buildReport(input.events, input.frame, days, now, heldState(input.events).ids);
  const after = snapshotOf(report, now.toISOString());
  const next: OptimizationRecord = { ...record, after, delta: deltaOf(record.before, after), verifiedAt: now.toISOString(), status: 'verified' };
  writeFileSync(recordPath(id), JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

export function formatSnapshot(snapshot: OptimizationSnapshot): string {
  return 'received ' + snapshot.received + ' · delivered ' + snapshot.delivered + ' · deferred ' + snapshot.deferred + ' · no-attention ' + snapshot.absorbed + ' · pending ' + snapshot.pending + ' · surfaced ' + snapshot.surfaced + ' · unacted ' + snapshot.unacted + ' · medianReentry ' + (snapshot.medianReentryMinutes === null ? 'n/a' : snapshot.medianReentryMinutes.toFixed(1) + 'm') + ' · debt ' + snapshot.debtCount + ' · regret ' + snapshot.regretCount;
}

export function formatDelta(delta: OptimizationDelta): string {
  return Object.keys(delta).map(key => key + ' ' + (delta[key as keyof OptimizationDelta] === null ? 'n/a' : (Number(delta[key as keyof OptimizationDelta]) >= 0 ? '+' : '') + delta[key as keyof OptimizationDelta])).join(' · ');
}

/** Persist an already-formed optimization record (e.g. fixed-window learning verification without rolling snapshots). */
export function saveOptimizationRecord(record: OptimizationRecord): void {
  mkdirSync(optimizationsDir(), { recursive: true });
  writeFileSync(recordPath(record.id), JSON.stringify(record, null, 2) + '\n', 'utf8');
}
