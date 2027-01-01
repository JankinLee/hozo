import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stateDir } from '../infrastructure/home.js';
import type { Frame, LearningScope, LedgerEvent, RegretKind } from '../core/types.js';
import { autonomyAudit, type AutonomyCapability } from '../core/autonomy.js';
import { isPolicyEffective } from '../core/policy-gate.js';
import { calibrationMode, memoryEnabled } from './autonomy-decision.js';
import { deriveMemories, type AutonomyMemoryItem } from './autonomy-memory.js';
import { inferActionRegrets, learningApplyError, proposeLearningChanges, type LearningProposal, type LearningSignal } from './learning.js';
import { isNoAttention } from '../core/allocation-semantics.js';

export const REVIEW_MIN_NEW_ACTIONS = 10;
const REVIEW_INTERVAL_MS = 24 * 3600 * 1000;
const RETIRE_DORMANT_MS = 180 * 3600 * 1000;

export interface MemoryLearningProposal extends LearningProposal {
  scope: LearningScope;
  memoryId: string;
  origin: 'memory';
}
export interface LegacyListedLearningProposal extends LearningProposal {
  origin: 'legacy';
}
export type ListedLearningProposal = MemoryLearningProposal | LegacyListedLearningProposal;

export interface SuppressedMemoryProposal { memoryId: string; holdMemoryId: string; reason: 'covered_by_autonomy_hold' }
export interface MemoryProposalAdvisory { memoryId: string; reason: string }
export interface MemoryProposalResult {
  proposals: MemoryLearningProposal[];
  suppressed: SuppressedMemoryProposal[];
  advisories: MemoryProposalAdvisory[];
}

function sameScope(a: AutonomyMemoryItem['scope'], b: AutonomyMemoryItem['scope']): boolean {
  return a.source === b.source && a.class === b.class && a.kind === b.kind;
}

function learningScope(scope: AutonomyMemoryItem['scope']): LearningScope {
  return { ...(scope.class !== undefined ? { class: scope.class } : {}), ...(scope.kind !== undefined ? { kind: scope.kind } : {}) };
}

export interface LearningHoldContext {
  frame?: Frame;
  env?: NodeJS.ProcessEnv;
}

const HOLD_POLICY: Partial<Record<AutonomyCapability, string>> = {
  self_heal: 'P-ATTN-02',
  low_risk_decide: 'P-ATTN-02',
};

/**
 * N4 P1-1: an active autonomy memory suppresses a should_show proposal only when the hold
 * would actually alter the next route: calibration is in `hold` mode and the frame would
 * otherwise allow that capability (same level and policy gate as route()).
 * In observe/off, memory-disabled, or when the frame no longer allows the capability, the
 * hold is ineffective and should_show must stay available.
 */
function holdWouldApply(frame: Frame | undefined, capability: string | undefined): boolean {
  if (!frame || !capability) return false;
  const policy = HOLD_POLICY[capability as AutonomyCapability];
  if (!policy) return false;
  if (!autonomyAudit(frame, capability as AutonomyCapability).allowed) return false;
  return isPolicyEffective(frame, policy);
}

/** Only the five existing LearningSignal values are eligible; then filter to signals that can justify the requested target/type. */
export function toLearningSignals(memory: Pick<AutonomyMemoryItem, 'support'>, target: LearningProposal['target'], type: RegretKind): LearningSignal[] {
  const allowed = new Set<LearningSignal>(['pull_now', 'unpull', 'defer', 'edited', 'ignore']);
  let wanted: LearningSignal[] = [];
  if (target === 'cutJ' && type === 'should_not_show') wanted = ['ignore'];
  else if (target === 'cutJ' && type === 'should_show') wanted = ['pull_now'];
  else if (target === 'window' && type === 'wrong_time') wanted = ['pull_now'];
  if (wanted.length === 0) return [];
  const out = new Set<LearningSignal>();
  for (const ref of memory.support) {
    if (ref.stance !== 'support' || ref.selfExposed === true) continue;
    if (allowed.has(ref.signal as LearningSignal) && wanted.includes(ref.signal as LearningSignal)) out.add(ref.signal as LearningSignal);
  }
  return [...out].sort();
}

/** Deterministic mapping: only active timing memories, scoped, with a required signal for the target/type. */
export function proposeLearningFromMemory(memories: AutonomyMemoryItem[], _events: LedgerEvent[] = [], context: LearningHoldContext = {}): MemoryProposalResult {
  const proposals: MemoryLearningProposal[] = [];
  const suppressed: SuppressedMemoryProposal[] = [];
  const advisories: MemoryProposalAdvisory[] = [];
  const env = context.env ?? process.env;
  const holdsCanApply = calibrationMode(env) === 'hold' && memoryEnabled(env);
  for (const memory of memories) {
    if (memory.status !== 'active' || memory.claim.topic !== 'timing') continue;
    const independent = memory.support.filter(ref => !ref.selfExposed);
    const count = new Set(independent.map(ref => ref.requestId)).size;
    const regretIds = [...new Set(independent.map(ref => ref.ref))].sort();
    const scope = learningScope(memory.scope);
    const build = (target: LearningProposal['target'], type: RegretKind, signals: LearningSignal[]): MemoryLearningProposal => ({
      id: 'proposal:mem:' + memory.id + ':' + target + ':' + type,
      target, type, count, regretIds, sources: [memory.scope.source], signals,
      confidence: 'medium', requiresHumanConfirm: true,
      suggestedChange: type === 'should_not_show'
        ? 'may indicate should_not_show: repeated user ignores justify demoting this scope to glance (' + signals.join(' + ') + ')'
        : type === 'should_show'
          ? 'may indicate should_show: pull-now after no-attention justifies surfacing this scope now (' + signals.join(' + ') + ')'
          : 'may indicate wrong_time: pull-now after a deferred window justifies promoting this scope to now (' + signals.join(' + ') + ')',
      scope, memoryId: memory.id, origin: 'memory',
    });
    if (memory.claim.direction === 'later') {
      const signals = toLearningSignals(memory, 'cutJ', 'should_not_show');
      if (signals.length === 0) advisories.push({ memoryId: memory.id, reason: 'no_applicable_signal' });
      else proposals.push(build('cutJ', 'should_not_show', signals));
      continue;
    }
    const pulls = independent.filter(ref => ref.signal === 'pull_now');
    if (pulls.length === 0) { advisories.push({ memoryId: memory.id, reason: 'no_applicable_signal' }); continue; }
    let emitted = false;
    const noAttentionRef = pulls.find(ref => !!ref.judged && isNoAttention(ref.judged));
    if (noAttentionRef) {
      const capability = noAttentionRef.judged?.capability;
      const hold = holdsCanApply && capability && holdWouldApply(context.frame, capability)
        ? memories.find(m => m.status === 'active' && m.claim.topic === 'autonomy' && m.claim.capability === capability && sameScope(m.scope, memory.scope))
        : undefined;
      if (hold) suppressed.push({ memoryId: memory.id, holdMemoryId: hold.id, reason: 'covered_by_autonomy_hold' });
      else {
        const signals = toLearningSignals(memory, 'cutJ', 'should_show');
        if (signals.length === 0) advisories.push({ memoryId: memory.id, reason: 'no_applicable_signal' });
        else { proposals.push(build('cutJ', 'should_show', signals)); emitted = true; }
      }
    }
    if (pulls.some(ref => ref.judged?.disposition === 'accept' && ref.judged?.form === 'defer' && ref.judged.visibility !== 'absorbed')) {
      const signals = toLearningSignals(memory, 'window', 'wrong_time');
      if (signals.length === 0) advisories.push({ memoryId: memory.id, reason: 'no_applicable_signal' });
      else { proposals.push(build('window', 'wrong_time', signals)); emitted = true; }
    }
    if (!emitted && !noAttentionRef && !pulls.some(ref => ref.judged?.disposition === 'accept' && ref.judged?.form === 'defer' && ref.judged?.visibility !== 'absorbed')) {
      advisories.push({ memoryId: memory.id, reason: 'no_applicable_signal' });
    }
  }
  proposals.sort((a, b) => a.id.localeCompare(b.id));
  suppressed.sort((a, b) => a.memoryId.localeCompare(b.memoryId));
  advisories.sort((a, b) => a.memoryId.localeCompare(b.memoryId) || a.reason.localeCompare(b.reason));
  return { proposals, suppressed, advisories };
}

/**
 * UI/API/CLI single source for user-facing learning proposals.
 * - memory-derived scoped proposals come first (always applicable by construction);
 * - legacy cutJ should_show is permanently dropped;
 * - other legacy proposals are hidden only when an APPLICABLE memory proposal covers source+target+type.
 */
export function listLearningProposals(events: LedgerEvent[], now: Date = new Date(), context: LearningHoldContext = {}): ListedLearningProposal[] {
  const memories = deriveMemories(events, now);
  const memoryProps = proposeLearningFromMemory(memories, events, context).proposals.filter(p => learningApplyError(p) === undefined);
  const legacy = proposeLearningChanges(inferActionRegrets(events)).filter(p => !(p.target === 'cutJ' && p.type === 'should_show'));
  const out: ListedLearningProposal[] = [...memoryProps];
  for (const p of legacy) {
    const covered = memoryProps.some(m => m.target === p.target && m.type === p.type && m.sources.some(s => p.sources.includes(s)) && learningApplyError(m) === undefined);
    if (covered) continue;
    out.push({ ...p, origin: 'legacy' });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export interface MemoryAutonomyNotes {
  holds: Array<{ capability: string; memoryId: string; scope: AutonomyMemoryItem['scope']; expiresAt: string }>;
  notes: string[];
}

export interface MemoryReview {
  generatedAt: string;
  admitted: string[];
  contested: string[];
  dormant: string[];
  held: string[];
  learningProposals: ListedLearningProposal[];
  autonomyNotes: MemoryAutonomyNotes;
  retireCandidates: string[];
  suppressed: SuppressedMemoryProposal[];
  advisories: MemoryProposalAdvisory[];
  inputDigest: string;
}

export function reviewMemory(events: LedgerEvent[], now: Date = new Date(), context: LearningHoldContext = {}): MemoryReview {
  const memories = deriveMemories(events, now);
  const mapping = proposeLearningFromMemory(memories, events, context);
  const heldItems = memories.filter(m => m.status === 'active' && m.claim.topic === 'autonomy');
  const holds = heldItems.map(m => {
    const claim = m.claim as Extract<AutonomyMemoryItem['claim'], { topic: 'autonomy' }>;
    return { capability: claim.capability, memoryId: m.id, scope: m.scope, expiresAt: m.expiresAt };
  }).sort((a, b) => a.memoryId.localeCompare(b.memoryId));
  const nowMs = now.getTime();
  const retireCandidates = memories.filter(m => m.status === 'dormant' && nowMs - Date.parse(m.expiresAt) > RETIRE_DORMANT_MS).map(m => m.id).sort();
  return {
    generatedAt: now.toISOString(),
    admitted: memories.filter(m => m.status === 'active').map(m => m.id).sort(),
    contested: memories.filter(m => m.status === 'contested').map(m => m.id).sort(),
    dormant: memories.filter(m => m.status === 'dormant').map(m => m.id).sort(),
    held: holds.map(h => h.memoryId),
    learningProposals: listLearningProposals(events, now, context),
    autonomyNotes: {
      holds,
      notes: holds.map(h => h.capability + ' on ' + h.scope.source + (h.scope.class ? '/' + h.scope.class : '') + (h.scope.kind ? '/' + h.scope.kind : '') + ' held until ' + h.expiresAt),
    },
    retireCandidates,
    suppressed: mapping.suppressed,
    advisories: mapping.advisories,
    inputDigest: events.length + ':' + createHash('sha1').update(JSON.stringify(events)).digest('hex').slice(0, 16),
  };
}

function decisiveUserAction(e: LedgerEvent): boolean {
  if (e.kind === 'acted' || e.kind === 'ignore' || e.kind === 'defer' || e.kind === 'resurface' || e.kind === 'unpull' || e.kind === 'memory_feedback') return true;
  if (e.kind === 'allocation' && e.allocation.pulledNow === true) return true;
  if (e.kind === 'resolution' && e.resolution.by === 'user' && e.resolution.status === 'succeeded') return true;
  return false;
}

export function shouldReviewMemory(input: { events: LedgerEvent[]; now: Date; lastReviewAt?: string }): boolean {
  const { events, now, lastReviewAt } = input;
  if (!lastReviewAt) return true;
  const last = Date.parse(lastReviewAt);
  if (!Number.isFinite(last)) return true;
  if (now.getTime() - last >= REVIEW_INTERVAL_MS) return true;
  let count = 0;
  for (const e of events) {
    if (!decisiveUserAction(e)) continue;
    const t = Date.parse(e.at);
    if (Number.isFinite(t) && t > last && t <= now.getTime()) count++;
  }
  return count >= REVIEW_MIN_NEW_ACTIONS;
}

export function memoryReviewPath(): string {
  return join(stateDir(), 'memory', 'review.json');
}

export function readMemoryReviewCache(cachePath: string = memoryReviewPath()): MemoryReview | undefined {
  try {
    const raw = JSON.parse(readFileSync(cachePath, 'utf8')) as MemoryReview;
    if (!raw || typeof raw !== 'object' || typeof raw.generatedAt !== 'string') return undefined;
    return raw;
  } catch { return undefined; }
}

export function writeMemoryReviewCache(review: MemoryReview, cachePath: string = memoryReviewPath()): void {
  const path = cachePath;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(review, null, 2), 'utf8');
}

/** Called by daemon tick and CLI review. Cache is non-authoritative: corrupt/missing simply recomputes. */
export function reviewMemoryIfDue(events: LedgerEvent[], now: Date = new Date(), cachePath: string = memoryReviewPath(), context: LearningHoldContext = {}): MemoryReview | undefined {
  const cache = readMemoryReviewCache(cachePath);
  if (!shouldReviewMemory({ events, now, lastReviewAt: cache?.generatedAt })) return undefined;
  const review = reviewMemory(events, now, context);
  try { writeMemoryReviewCache(review, cachePath); } catch { /* cache is non-authoritative */ }
  return review;
}
