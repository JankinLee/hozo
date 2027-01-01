import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { FrictionCard } from './friction-cards.js';
import { writeTextAtomic } from './autonomy-recovery.js';

export type DozingCatOutboxStatus = 'pending' | 'accepted' | 'rejected';
export type DozingCatOutboxDecision = 'accept' | 'reject';

export interface DozingCatOutboxReview {
  status: DozingCatOutboxStatus;
  reviewedBy: string | null;
  reviewedAt: string | null;
  decision: DozingCatOutboxDecision | null;
}

export interface DozingCatOutboxEntry {
  schemaVersion: 1;
  source: 'hozo-friction-card';
  id: string;
  /** pending until a human reviews it; Hozo never marks it accepted itself. */
  status: DozingCatOutboxStatus;
  frictionCardId: string;
  frictionKind: FrictionCard['kind'];
  title: string;
  /** Sanitized aggregate summary: never includes raw request ids, summaries, cwd or secrets. */
  summary: string;
  frequency: number;
  firstAt: string;
  lastAt: string;
  attentionCost: string;
  risk: string;
  minimalVerification: string[];
  suggestedAction: string;
  relatedCards: string[];
  provenance: { host: 'hozo'; frictionCardId: string };
  createdAt: string;
  updatedAt: string;
  review: DozingCatOutboxReview;
}

export interface DozingCatOutboxSync {
  dir: string;
  path: string;
  written: boolean;
  unchanged: boolean;
  entry: DozingCatOutboxEntry;
}

const KIND_TO_CARDS: Record<FrictionCard['kind'], string[]> = {
  source_receipt_unresolved: ['dc-hook-observability', 'dc-agent-permission-system', 'dc-automation-pipeline'],
  reply_outbox_stuck: ['dc-automation-pipeline', 'dc-hook-observability', 'dc-agent-deployment'],
  held_unreleased: ['dc-hook-observability', 'dc-automation-pipeline', 'dc-friction-as-signal'],
  repeated_fallback: ['dc-friction-as-signal', 'dc-automation-pipeline', 'dc-decision-first', 'dc-hook-observability'],
  repeated_ignore: ['dc-friction-as-signal', 'dc-automation-pipeline', 'dc-decision-first', 'dc-workflow-sedimentation'],
};
const FRICTION_KINDS = new Set(Object.keys(KIND_TO_CARDS));
const OUTBOX_STATUSES = new Set<string>(['pending', 'accepted', 'rejected']);

export function dozingCatOutboxFileName(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+/, '').slice(0, 80) || 'dozing-cat-outbox';
  return safe + '-' + createHash('sha1').update(id).digest('hex').slice(0, 8) + '.json';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

export function isDozingCatOutboxEntry(value: unknown, expectedId?: string): value is DozingCatOutboxEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, any>;
  return entry.schemaVersion === 1
    && entry.source === 'hozo-friction-card'
    && typeof entry.id === 'string' && entry.id.length > 0
    && (expectedId === undefined || entry.id === expectedId)
    && typeof entry.status === 'string' && entry.status.length > 0
    && typeof entry.frictionCardId === 'string'
    && typeof entry.frictionKind === 'string' && FRICTION_KINDS.has(entry.frictionKind)
    && typeof entry.title === 'string'
    && typeof entry.summary === 'string'
    && typeof entry.frequency === 'number' && Number.isFinite(entry.frequency) && entry.frequency >= 0
    && typeof entry.firstAt === 'string' && typeof entry.lastAt === 'string'
    && typeof entry.attentionCost === 'string' && typeof entry.risk === 'string'
    && isStringArray(entry.minimalVerification) && typeof entry.suggestedAction === 'string'
    && isStringArray(entry.relatedCards)
    && typeof entry.provenance === 'object' && entry.provenance !== null
    && entry.provenance.host === 'hozo' && typeof entry.provenance.frictionCardId === 'string'
    && typeof entry.createdAt === 'string' && entry.createdAt.length > 0
    && typeof entry.updatedAt === 'string'
    && typeof entry.review === 'object' && entry.review !== null
    && typeof entry.review.status === 'string'
    && OUTBOX_STATUSES.has(entry.status) && OUTBOX_STATUSES.has(entry.review.status)
    && entry.status === entry.review.status
    && (entry.review.reviewedBy === null || typeof entry.review.reviewedBy === 'string')
    && (entry.review.reviewedAt === null || typeof entry.review.reviewedAt === 'string')
    && (entry.review.decision === null || typeof entry.review.decision === 'string')
    && (entry.review.status === 'pending'
      ? entry.review.reviewedBy === null && entry.review.reviewedAt === null && entry.review.decision === null
      : (entry.review.status === 'accepted' ? entry.review.decision === 'accept' : entry.review.decision === 'reject')
        && typeof entry.review.reviewedBy === 'string' && entry.review.reviewedBy.trim().length > 0
        && typeof entry.review.reviewedAt === 'string' && Number.isFinite(Date.parse(entry.review.reviewedAt)));
}

function readExistingEntry(path: string, expectedId: string): DozingCatOutboxEntry {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isDozingCatOutboxEntry(parsed, expectedId)) throw new Error('invalid Dozing-cat outbox file: ' + path);
  return parsed;
}

/** Build a sanitized, provenance-bearing pending candidate for Human review; never writes Dozing-cat. */
export function buildDozingCatOutboxEntry(card: FrictionCard, options: { at?: string; relatedCards?: string[] } = {}): DozingCatOutboxEntry {
  const at = options.at ?? new Date().toISOString();
  return {
    schemaVersion: 1, source: 'hozo-friction-card', id: 'dozing-cat-outbox:' + card.id, status: 'pending',
    frictionCardId: card.id, frictionKind: card.kind, title: card.title,
    summary: 'Hozo Friction Feed 的真实候选：' + card.title + '；观察窗口内 ' + card.frequency + ' 次（' + card.firstAt + ' 至 ' + card.lastAt + '）。仅作为待审方案/约束输入，不自动写入 Dozing-cat。',
    frequency: card.frequency, firstAt: card.firstAt, lastAt: card.lastAt,
    attentionCost: card.attentionCost, risk: card.risk,
    minimalVerification: card.minimalVerification, suggestedAction: card.suggestedAction,
    relatedCards: options.relatedCards ?? KIND_TO_CARDS[card.kind],
    provenance: { host: 'hozo', frictionCardId: card.id },
    createdAt: at, updatedAt: at,
    review: { status: 'pending', reviewedBy: null, reviewedAt: null, decision: null },
  };
}

/**
 * Write a pending Dozing-cat feedback candidate into Hozo's local review outbox. Existing schema-invalid
 * files fail closed. Once a human changes status/review, Hozo never overwrites the entry.
 */
export function syncDozingCatOutbox(entry: DozingCatOutboxEntry, dir: string): DozingCatOutboxSync {
  if (!isDozingCatOutboxEntry(entry)) throw new Error('invalid Dozing-cat outbox entry');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, dozingCatOutboxFileName(entry.id));
  let createdAt = entry.createdAt;
  if (existsSync(path)) {
    const existing = readExistingEntry(path, entry.id);
    if (existing.status !== 'pending' || existing.review.status !== 'pending') {
      return { dir, path, written: false, unchanged: true, entry: existing };
    }
    createdAt = existing.createdAt;
  }
  const next = { ...entry, createdAt };
  const text = JSON.stringify(next, null, 2) + '\n';
  if (existsSync(path) && readFileSync(path, 'utf8') === text) return { dir, path, written: false, unchanged: true, entry: next };
  writeTextAtomic(path, text);
  return { dir, path, written: true, unchanged: false, entry: next };
}

/** List pending/reviewed entries for human inspection; an invalid file throws rather than being hidden. */
export function listDozingCatOutbox(dir: string): DozingCatOutboxEntry[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => name.endsWith('.json')).sort().map(name => {
    const path = join(dir, name);
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isDozingCatOutboxEntry(parsed)) throw new Error('invalid Dozing-cat outbox file: ' + path);
    return parsed;
  });
}
