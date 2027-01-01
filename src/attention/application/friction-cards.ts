import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { FrictionCandidate, FrictionFeed } from './friction-feed.js';
import { writeTextAtomic } from './autonomy-recovery.js';

export interface FrictionCard {
  schemaVersion: 1;
  source: 'friction-feed';
  /** `candidate` when derived; a human/reviewer may change it, and sync never overwrites non-candidate statuses. */
  status: string;
  id: string;
  kind: FrictionCandidate['kind'];
  title: string;
  frequency: number;
  firstAt: string;
  lastAt: string;
  evidence: string[];
  attentionCost: string;
  risk: string;
  minimalVerification: string[];
  suggestedAction: string;
  createdAt: string;
  updatedAt: string;
}

export interface FrictionOutboxSync {
  dir: string;
  written: string[];
  unchanged: string[];
  /** Older card files not present in the current feed. They are retained until reviewed; never auto-deleted. */
  retained: string[];
}

/** Deterministic, path-safe and collision-resistant file name for a candidate id. */
export function frictionCardFileName(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+/, '').slice(0, 80) || 'friction-card';
  return safe + '-' + createHash('sha1').update(id).digest('hex').slice(0, 8) + '.json';
}

function toCard(candidate: FrictionCandidate, createdAt: string, updatedAt: string): FrictionCard {
  return {
    schemaVersion: 1, source: 'friction-feed', status: 'candidate',
    id: candidate.id, kind: candidate.kind, title: candidate.title,
    frequency: candidate.frequency, firstAt: candidate.firstAt, lastAt: candidate.lastAt,
    evidence: candidate.evidence,
    attentionCost: candidate.attentionCost, risk: candidate.risk,
    minimalVerification: candidate.minimalVerification, suggestedAction: candidate.suggestedAction,
    createdAt, updatedAt,
  };
}

const FRICTION_KINDS = new Set<FrictionCandidate['kind']>(['source_receipt_unresolved', 'reply_outbox_stuck', 'held_unreleased', 'repeated_fallback', 'repeated_ignore']);

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/** Full shape guard for a persisted Friction Card; any schema-invalid file must fail closed. */
export function isFrictionCard(value: unknown, expectedId?: string): value is FrictionCard {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const card = value as Record<string, unknown>;
  return card.schemaVersion === 1
    && card.source === 'friction-feed'
    && typeof card.id === 'string'
    && (expectedId === undefined || card.id === expectedId)
    && typeof card.status === 'string' && card.status.length > 0
    && typeof card.kind === 'string' && FRICTION_KINDS.has(card.kind as FrictionCandidate['kind'])
    && typeof card.title === 'string'
    && typeof card.frequency === 'number' && Number.isFinite(card.frequency) && card.frequency >= 0
    && typeof card.firstAt === 'string' && typeof card.lastAt === 'string'
    && isStringArray(card.evidence)
    && typeof card.attentionCost === 'string' && typeof card.risk === 'string'
    && isStringArray(card.minimalVerification)
    && typeof card.suggestedAction === 'string'
    && typeof card.createdAt === 'string' && card.createdAt.length > 0
    && typeof card.updatedAt === 'string';
}

function readExistingCard(path: string, expectedId: string): FrictionCard {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isFrictionCard(parsed, expectedId)) throw new Error('invalid Friction Card outbox file: ' + path);
  return parsed;
}

/** Read one persisted Friction Card from the review outbox; throws when absent or schema-invalid. */
export function readFrictionCardFromOutbox(dir: string, id: string): FrictionCard {
  const path = join(dir, frictionCardFileName(id));
  if (!existsSync(path)) throw new Error('Friction Card not found in outbox: ' + id);
  return readExistingCard(path, id);
}

/**
 * Materialize Friction Card candidate files into the local review outbox. This is a notifier step only:
 * it writes one derived JSON file per current candidate, preserves createdAt across scans, and never
 * deletes older cards, mutates the ledger/Frame/policy/source state, or executes the suggested action.
 * A malformed existing card throws (fail-closed) rather than being overwritten.
 */
export function syncFrictionCardOutbox(feed: FrictionFeed, dir: string): FrictionOutboxSync {
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  const unchanged: string[] = [];
  const current = new Set<string>();
  for (const candidate of feed.candidates) {
    const fileName = frictionCardFileName(candidate.id);
    current.add(fileName);
    const path = join(dir, fileName);
    let createdAt = feed.scannedAt;
    if (existsSync(path)) {
      const existing = readExistingCard(path, candidate.id);
      // A non-candidate status means a human/reviewer already changed this card; never overwrite it.
      if (existing.status !== 'candidate') { unchanged.push(fileName); continue; }
      createdAt = existing.createdAt;
    }
    const text = JSON.stringify(toCard(candidate, createdAt, feed.scannedAt), null, 2) + '\n';
    if (existsSync(path) && readFileSync(path, 'utf8') === text) { unchanged.push(fileName); continue; }
    writeTextAtomic(path, text);
    written.push(fileName);
  }
  const retained = readdirSync(dir).filter(name => name.endsWith('.json') && !current.has(name)).sort();
  return { dir, written, unchanged, retained };
}
