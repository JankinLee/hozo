import rawIndex from './dozing-cat/index.json' with { type: 'json' };
import { isLocalYmd, localYmd } from '../core/surface-state.js';

/** Read-only Solution/Constraint Cards derived from Dozing-cat wiki pages. The JSON is bundled with Hozo so
 *  retrieval works while Dozing-cat is offline; Dozing-cat remains the source host and is never written here. */

export type DozingCatCardKind = 'solution' | 'constraint';

export interface DozingCatSource {
  repository: string;
  path: string;
  pageType: string;
  maturity: string;
  sourceCreated: string;
  sourceUpdated: string;
  sourceStatus?: string;
  sha256: string;
}

export interface DozingCatParts { trigger: string; executor: string; verifier: string; notifier: string; }
export interface DozingCatSafeguards { degradation: string; alert: string; idempotency: string; }
export interface DozingCatEvidence { maturity: string; caveats: string[]; }
export interface DozingCatReview { status: string; reviewAt: string; }
export interface DozingCatDisposition { action: string; at: string; reason: string; }

export interface DozingCatCard {
  id: string;
  kind: DozingCatCardKind;
  title: string;
  summary: string;
  source: DozingCatSource;
  useWhen: string[];
  dontUseWhen: string[];
  parts: DozingCatParts;
  constraints: string[];
  failureModes: string[];
  safeguards: DozingCatSafeguards;
  evidence: DozingCatEvidence;
  hozoUse: string[];
  hozoBoundary?: string;
  hozoDisposition?: DozingCatDisposition;
  review: DozingCatReview;
}

export interface DozingCatIndex {
  schemaVersion: number;
  library: string;
  readOnly: true;
  extractedAt: string;
  sourceRepo: string;
  sourceRoot?: string;
  extractionNote: string;
  cards: DozingCatCard[];
}

function fail(path: string, message: string): never {
  throw new Error('dozing-cat index: ' + path + ' ' + message);
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'must be an object');
  return value as Record<string, unknown>;
}

function asString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) fail(path, 'must be a non-empty string');
  return value;
}

function asOptionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  return asString(value, path);
}

function asStringArray(value: unknown, path: string, minItems = 0): string[] {
  if (!Array.isArray(value)) fail(path, 'must be an array');
  if (value.length < minItems) fail(path, 'must contain at least ' + minItems + ' item(s)');
  return value.map((item, index) => asString(item, path + '[' + index + ']'));
}

function parseCard(value: unknown, path: string): DozingCatCard {
  const raw = asObject(value, path);
  const kind = asString(raw.kind, path + '.kind');
  if (kind !== 'solution' && kind !== 'constraint') fail(path + '.kind', 'must be solution or constraint');
  const source = asObject(raw.source, path + '.source');
  const parts = asObject(raw.parts, path + '.parts');
  const safeguards = asObject(raw.safeguards, path + '.safeguards');
  const evidence = asObject(raw.evidence, path + '.evidence');
  const review = asObject(raw.review, path + '.review');
  const sha = asString(source.sha256, path + '.source.sha256');
  if (!/^[0-9a-f]{64}$/.test(sha)) fail(path + '.source.sha256', 'must be a lowercase sha256 hex digest');
  const card: DozingCatCard = {
    id: asString(raw.id, path + '.id'),
    kind,
    title: asString(raw.title, path + '.title'),
    summary: asString(raw.summary, path + '.summary'),
    source: {
      repository: asString(source.repository, path + '.source.repository'),
      path: asString(source.path, path + '.source.path'),
      pageType: asString(source.pageType, path + '.source.pageType'),
      maturity: asString(source.maturity, path + '.source.maturity'),
      sourceCreated: asString(source.sourceCreated, path + '.source.sourceCreated'),
      sourceUpdated: asString(source.sourceUpdated, path + '.source.sourceUpdated'),
      ...(source.sourceStatus !== undefined ? { sourceStatus: asString(source.sourceStatus, path + '.source.sourceStatus') } : {}),
      sha256: sha,
    },
    useWhen: asStringArray(raw.useWhen, path + '.useWhen', 1),
    dontUseWhen: asStringArray(raw.dontUseWhen, path + '.dontUseWhen', 1),
    parts: {
      trigger: asString(parts.trigger, path + '.parts.trigger'),
      executor: asString(parts.executor, path + '.parts.executor'),
      verifier: asString(parts.verifier, path + '.parts.verifier'),
      notifier: asString(parts.notifier, path + '.parts.notifier'),
    },
    constraints: asStringArray(raw.constraints, path + '.constraints', 1),
    failureModes: asStringArray(raw.failureModes, path + '.failureModes', 1),
    safeguards: {
      degradation: asString(safeguards.degradation, path + '.safeguards.degradation'),
      alert: asString(safeguards.alert, path + '.safeguards.alert'),
      idempotency: asString(safeguards.idempotency, path + '.safeguards.idempotency'),
    },
    evidence: {
      maturity: asString(evidence.maturity, path + '.evidence.maturity'),
      caveats: asStringArray(evidence.caveats, path + '.evidence.caveats', 1),
    },
    hozoUse: asStringArray(raw.hozoUse, path + '.hozoUse', 1),
    review: {
      status: asString(review.status, path + '.review.status'),
      reviewAt: asString(review.reviewAt, path + '.review.reviewAt'),
    },
  };
  const boundary = asOptionalString(raw.hozoBoundary, path + '.hozoBoundary');
  if (boundary !== undefined) card.hozoBoundary = boundary;
  if (raw.hozoDisposition !== undefined) {
    const d = asObject(raw.hozoDisposition, path + '.hozoDisposition');
    card.hozoDisposition = {
      action: asString(d.action, path + '.hozoDisposition.action'),
      at: asString(d.at, path + '.hozoDisposition.at'),
      reason: asString(d.reason, path + '.hozoDisposition.reason'),
    };
  }
  return card;
}

export function validateDozingCatIndex(value: unknown): DozingCatIndex {
  const raw = asObject(value, 'root');
  if (raw.schemaVersion !== 1) fail('schemaVersion', 'must be 1');
  if (raw.library !== 'dozing-cat') fail('library', 'must be dozing-cat');
  if (raw.readOnly !== true) fail('readOnly', 'must be true');
  if (!Array.isArray(raw.cards)) fail('cards', 'must be an array');
  if (raw.cards.length < 6) fail('cards', 'must contain at least 6 cards');
  const cards = raw.cards.map((item, index) => parseCard(item, 'cards[' + index + ']'));
  const ids = new Set<string>();
  for (const card of cards) {
    if (ids.has(card.id)) fail('cards', 'duplicate id: ' + card.id);
    ids.add(card.id);
  }
  if (!cards.some(c => c.kind === 'solution')) fail('cards', 'must include at least one solution card');
  if (!cards.some(c => c.kind === 'constraint')) fail('cards', 'must include at least one constraint card');
  return {
    schemaVersion: 1,
    library: 'dozing-cat',
    readOnly: true,
    extractedAt: asString(raw.extractedAt, 'extractedAt'),
    sourceRepo: asString(raw.sourceRepo, 'sourceRepo'),
    ...(raw.sourceRoot !== undefined ? { sourceRoot: asString(raw.sourceRoot, 'sourceRoot') } : {}),
    extractionNote: asString(raw.extractionNote, 'extractionNote'),
    cards,
  };
}

export const DOZING_CAT_LIBRARY: DozingCatIndex = validateDozingCatIndex(rawIndex);

export interface DozingCatListFilter { kind?: DozingCatCardKind; }

export function listDozingCatCards(filter: DozingCatListFilter = {}): DozingCatCard[] {
  return DOZING_CAT_LIBRARY.cards.filter(card => filter.kind === undefined || card.kind === filter.kind);
}

export function getDozingCatCard(id: string): DozingCatCard | undefined {
  return DOZING_CAT_LIBRARY.cards.find(card => card.id === id);
}

function searchableText(card: DozingCatCard): string {
  return [
    card.id, card.kind, card.title, card.summary,
    card.source.repository, card.source.path, card.source.pageType, card.source.maturity,
    ...card.useWhen, ...card.dontUseWhen, ...card.constraints, ...card.failureModes, ...card.hozoUse,
    ...card.evidence.caveats,
    card.parts.trigger, card.parts.executor, card.parts.verifier, card.parts.notifier,
    card.safeguards.degradation, card.safeguards.alert, card.safeguards.idempotency,
    card.hozoBoundary ?? '', card.hozoDisposition?.reason ?? '',
  ].join('\n').toLowerCase();
}

export function searchDozingCatCards(query: string, filter: DozingCatListFilter = {}): DozingCatCard[] {
  const tokens = query.toLowerCase().split(/\s+/).map(token => token.trim()).filter(Boolean);
  if (tokens.length === 0) return listDozingCatCards(filter);
  return listDozingCatCards(filter).filter(card => {
    const text = searchableText(card);
    return tokens.every(token => text.includes(token));
  });
}

export type DozingCatReviewState = 'due' | 'upcoming' | 'ok' | 'invalid';
export interface DozingCatReviewItem {
  id: string;
  kind: DozingCatCardKind;
  title: string;
  reviewAt: string;
  reviewStatus: string;
  state: DozingCatReviewState;
  /** Calendar days until reviewAt; null when reviewAt is not a valid YYYY-MM-DD. */
  daysUntil: number | null;
}

/** Pure read-only review queue; due/past items first, then upcoming within horizon, with invalid dates visible last. */
export function buildDozingCatReviewQueue(cards: DozingCatCard[], now: Date = new Date(), horizonDays = 7): DozingCatReviewItem[] {
  if (!Number.isFinite(now.getTime())) throw new Error('review queue needs a valid now date');
  if (!Number.isFinite(horizonDays) || horizonDays < 0) throw new Error('review horizon must be a non-negative finite number');
  const horizon = Math.floor(horizonDays);
  const [year, month, day] = localYmd(now).split('-').map(Number);
  const todayUtc = Date.UTC(year, month - 1, day);
  return cards.map(card => {
    const reviewAt = card.review.reviewAt;
    const base = { id: card.id, kind: card.kind, title: card.title, reviewAt, reviewStatus: card.review.status };
    if (!isLocalYmd(reviewAt)) return { ...base, state: 'invalid' as const, daysUntil: null };
    const [y, m, d] = reviewAt.split('-').map(Number);
    const daysUntil = Math.round((Date.UTC(y, m - 1, d) - todayUtc) / 86_400_000);
    const state: DozingCatReviewState = daysUntil <= 0 ? 'due' : daysUntil <= horizon ? 'upcoming' : 'ok';
    return { ...base, state, daysUntil };
  }).sort((a, b) => {
    const difference = (a.daysUntil ?? Number.POSITIVE_INFINITY) - (b.daysUntil ?? Number.POSITIVE_INFINITY);
    return difference !== 0 ? difference : a.id.localeCompare(b.id);
  });
}

export function listDozingCatReviewQueue(now: Date = new Date(), horizonDays = 7): DozingCatReviewItem[] {
  return buildDozingCatReviewQueue(DOZING_CAT_LIBRARY.cards, now, horizonDays);
}
