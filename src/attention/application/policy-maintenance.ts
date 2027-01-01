import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { framePath as defaultFramePath, policiesPath } from '../infrastructure/home.js';
import { confirmedPolicyIds, IMPLEMENTED_POLICY_IDS } from '../core/policy-gate.js';
import { acquireAutonomyFrameLock, acquireFileLock, autonomyTransactionPath, recoverAutonomyTransaction, writeTextAtomic } from './autonomy-recovery.js';
import { loadFrame, parseFrameContent, updateFramePoliciesContent } from './frame.js';
import { invalidateRuntimePolicyCache, loadPolicies, policyHealth, type PolicyHealth, type PolicyHitStat } from './policy.js';
import type { Frame } from '../core/types.js';

export type PolicyMaintenanceActionKind = 'retire' | 'review' | 'drop_confirmation';

export interface PolicyMaintenanceAction {
  kind: PolicyMaintenanceActionKind;
  policyId: string;
  detail: string;
}

export type PolicyMaintenanceStats = Record<string, PolicyHitStat> | (() => Record<string, PolicyHitStat>);

export interface PolicyMaintenanceOptions {
  libraryPath?: string;
  framePath?: string;
  /** Needed to recover a pending autonomy transaction before touching Frame confirmations. */
  ledgerPath?: string;
  now?: Date;
  dryRun?: boolean;
  /** Either precomputed stats or a lazy provider (the daemon reads the ledger only when a review is due). */
  stats?: PolicyMaintenanceStats;
}

export interface PolicyMaintenanceResult {
  changed: boolean;
  dryRun: boolean;
  actions: PolicyMaintenanceAction[];
  libraryPath: string;
  framePath: string;
  backups: string[];
  health: PolicyHealth | null;
  warnings: string[];
}

const SUPERSEDED_BY: Record<string, string> = {
  'P-ATTN-01': 'Frame/Judge `never` boundary (already enforced without an A_attn policy)',
  'P-ATTN-03': 'explicit actionGrants / bounded_act (no delegate runtime exists)',
  'P-ATTN-06': 'no runtime consumer; re-add only with a real return/reject-pseudo path',
};

function dateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function reviewIntervalDays(review: unknown): number {
  const raw = typeof review === 'string' ? review.trim().toLowerCase() : '';
  if (raw === 'daily') return 1;
  if (raw === 'monthly') return 30;
  return 7;
}

function backupFile(path: string, backups: string[]): void {
  const backup = path + '.bak';
  copyFileSync(path, backup);
  if (!backups.includes(backup)) backups.push(backup);
}

/**
 * A_attn policy lifecycle maintenance (same ownership model as Hozo auto memory: the agent maintains it;
 * the user is not asked to curate routine lifecycle). It only does maintenance with no behavior expansion:
 * - retire active declarations that have no runtime consumer (they could never be effective);
 * - review active implemented policies when reviewAt is due, recording hit evidence and the next date;
 * - remove Frame.policies confirmations for retired/unknown/unimplemented entries so the Frame-confirmed
 *   gate and the library active+implemented set agree.
 * It never adds confirmations, changes rules/goals/boundaries/permissions/source authorization, or writes
 * Dozing-cat. Semantic/behavior/boundary changes remain owner decisions. File backups: <path>.bak.
 * Missing/unreadable library or a non-active/unreadable Frame is reported in warnings, never a partial write
 * hidden by an exception; Frame validation happens before the library is written.
 */
export function maintainPolicies(options: PolicyMaintenanceOptions = {}): PolicyMaintenanceResult {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const dryRun = options.dryRun === true;
  const libraryPath = options.libraryPath ?? process.env.HOZO_POLICIES ?? policiesPath();
  const framePath = options.framePath ?? defaultFramePath();
  const actions: PolicyMaintenanceAction[] = [];
  const backups: string[] = [];
  const warnings: string[] = [];
  const result = (changed: boolean, health: PolicyHealth | null): PolicyMaintenanceResult => ({
    changed, dryRun, actions, libraryPath, framePath, backups, health, warnings,
  });
  if (!existsSync(libraryPath)) {
    warnings.push('policy library not found: ' + libraryPath);
    return result(false, null);
  }
  let libraryBeforeText: string;
  try {
    libraryBeforeText = readFileSync(libraryPath, 'utf8');
  } catch (error) {
    warnings.push('policy library could not be read: ' + (error as Error).message);
    return result(false, null);
  }
  let raw: Record<string, unknown> | null;
  try {
    raw = parse(libraryBeforeText) as Record<string, unknown> | null;
  } catch (error) {
    warnings.push('policy library could not be read/parsed: ' + (error as Error).message);
    return result(false, null);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('policy library is empty or invalid');
    return result(false, null);
  }
  const policies = Array.isArray(raw.policies) ? raw.policies as Array<Record<string, unknown>> : [];
  let statsCache: { ok: boolean; stats: Record<string, PolicyHitStat> } | undefined;
  const loadStats = (): { ok: boolean; stats: Record<string, PolicyHitStat> } => {
    if (statsCache) return statsCache;
    try {
      statsCache = { ok: true, stats: typeof options.stats === 'function' ? options.stats() : (options.stats ?? {}) };
    } catch (error) {
      statsCache = { ok: false, stats: {} };
      warnings.push('policy hit stats unavailable for this review: ' + (error as Error).message);
    }
    return statsCache;
  };
  let journalPending = false;
  if (existsSync(framePath) && existsSync(autonomyTransactionPath(framePath))) {
    if (dryRun) {
      warnings.push('pending autonomy transaction; dry-run leaves it untouched and skips Frame confirmation cleanup');
    } else if (options.ledgerPath) {
      try {
        if (!recoverAutonomyTransaction(framePath, options.ledgerPath)) warnings.push('pending autonomy transaction could not be recovered; Frame confirmation cleanup skipped');
      } catch (error) {
        warnings.push('pending autonomy transaction recovery failed: ' + (error as Error).message);
      }
    } else {
      warnings.push('pending autonomy transaction found; recover it before maintenance (ledgerPath not provided); Frame confirmation cleanup skipped');
    }
    journalPending = existsSync(autonomyTransactionPath(framePath));
  }
  let frame: Frame | undefined;
  let frameContent: string | undefined;
  if (existsSync(framePath)) {
    try {
      frameContent = readFileSync(framePath, 'utf8');
      frame = loadFrame(framePath, { policiesPath: libraryPath });
    } catch (error) {
      frame = undefined;
      frameContent = undefined;
      warnings.push('Frame not readable/active; Frame confirmation cleanup skipped: ' + (error as Error).message);
    }
  } else {
    warnings.push('Frame not found; Frame confirmation cleanup skipped: ' + framePath);
  }
  const finalHealth = (): PolicyHealth | null => {
    if (dryRun || !frame) return null;
    try {
      return policyHealth(loadPolicies(libraryPath), loadFrame(framePath, { policiesPath: libraryPath }), {}, now);
    } catch {
      return null;
    }
  };
  if (raw.status !== 'active') return result(false, finalHealth());
  let libraryChanged = false;
  let libraryWriteFailed = false;
  const libraryMeta = raw.library && typeof raw.library === 'object' && !Array.isArray(raw.library) ? raw.library as Record<string, unknown> : undefined;
  const reviewDays = reviewIntervalDays(libraryMeta?.review);

  for (const p of policies) {
    if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.id !== 'string') continue;
    const id = p.id;
    const status = typeof p.status === 'string' ? p.status : 'active';
    const implemented = IMPLEMENTED_POLICY_IDS.has(id);
    if (status === 'active' && !implemented) {
      p.status = 'retired';
      p.retiredAt = nowIso;
      p.retiredBy = 'a_attn';
      p.retiredReason = 'no runtime consumer in this build; an active declaration would be a dead label';
      if (SUPERSEDED_BY[id]) p.supersededBy = SUPERSEDED_BY[id];
      actions.push({ kind: 'retire', policyId: id, detail: 'active policy has no runtime consumer; retired (no behavior change)' + (SUPERSEDED_BY[id] ? '; superseded by ' + SUPERSEDED_BY[id] : '') });
      libraryChanged = true;
      continue;
    }
    if (status !== 'active' || !implemented || typeof p.reviewAt !== 'string') continue;
    const due = Date.parse(p.reviewAt);
    if (!Number.isFinite(due) || due > now.getTime()) continue;
    const statResult = loadStats();
    if (!statResult.ok) {
      warnings.push('review skipped for ' + id + ': hit stats unavailable; reviewAt left unchanged');
      continue;
    }
    const hits = statResult.stats[id]?.hits ?? 0;
    const lastHit = statResult.stats[id]?.lastHit ?? null;
    const nextReview = new Date(now.getTime() + reviewDays * 86400_000).toISOString().slice(0, 10);
    p.lastReviewedAt = nowIso;
    p.reviewedBy = 'a_attn';
    p.reviewCount = (typeof p.reviewCount === 'number' ? p.reviewCount : 0) + 1;
    p.lastReviewHits = hits;
    p.lastReviewLastHit = lastHit;
    p.reviewAt = nextReview;
    actions.push({ kind: 'review', policyId: id, detail: 'active implemented policy reviewed; hits=' + (hits ?? 'unknown') + ' lastHit=' + (lastHit ?? '-') + '; next reviewAt=' + nextReview });
    libraryChanged = true;
  }

  if (libraryChanged) {
    raw.asOf = dateOnly(now);
    if (!raw.library || typeof raw.library !== 'object' || Array.isArray(raw.library)) raw.library = {};
    const lib = raw.library as Record<string, unknown>;
    lib.maintainedBy = 'a_attn';
    lib.lastMaintainedAt = nowIso;
    if (!dryRun) {
      let release: (() => void) | undefined;
      try {
        release = acquireFileLock(libraryPath + '.maintenance.lock');
        if (readFileSync(libraryPath, 'utf8') !== libraryBeforeText) {
          warnings.push('policy library changed concurrently; maintenance skipped without overwriting');
          libraryChanged = false;
          libraryWriteFailed = true;
          actions.length = 0;
        } else {
          backupFile(libraryPath, backups);
          writeTextAtomic(libraryPath, stringify(raw, { lineWidth: 0 }));
          invalidateRuntimePolicyCache();
        }
      } catch (error) {
        warnings.push('policy library write failed: ' + (error as Error).message);
        libraryChanged = false;
        libraryWriteFailed = true;
        actions.length = 0;
      } finally {
        if (release) release();
      }
    }
  }

  const keepIds = new Set(policies
    .filter(p => p && typeof p === 'object' && !Array.isArray(p) && typeof p.id === 'string' && p.status === 'active' && IMPLEMENTED_POLICY_IDS.has(p.id))
    .map(p => String(p.id)));
  let frameChanged = false;
  if (frame && frameContent !== undefined && !libraryWriteFailed && !journalPending) {
    const confirmed = [...confirmedPolicyIds(frame)];
    const removed = confirmed.filter(id => !keepIds.has(id));
    if (removed.length > 0) {
      let release: (() => void) | undefined;
      try {
        release = acquireAutonomyFrameLock(framePath);
        const current = readFileSync(framePath, 'utf8');
        const currentConfirmed = [...confirmedPolicyIds(parseFrameContent(current))];
        const next = currentConfirmed.filter(id => keepIds.has(id));
        if (next.length !== currentConfirmed.length) {
          const after = updateFramePoliciesContent(current, next);
          if (!dryRun) {
            backupFile(framePath, backups);
            writeTextAtomic(framePath, after);
          }
          for (const id of currentConfirmed.filter(id => !keepIds.has(id))) {
            actions.push({ kind: 'drop_confirmation', policyId: id, detail: 'removed stale Frame confirmation: policy is not active+implemented in the library' });
          }
          frameChanged = true;
        }
      } catch (error) {
        warnings.push('Frame confirmation cleanup failed: ' + (error as Error).message);
      } finally {
        if (release) release();
      }
    }
  }

  const changed = libraryChanged || frameChanged;
  return result(changed, finalHealth());
}
