import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { FrictionCard } from './friction-cards.js';
import { writeTextAtomic } from './autonomy-recovery.js';

export interface AutomationCandidateConfirmation {
  required: boolean;
  status: string;
  reason: string;
}

export interface AutomationCandidate {
  schemaVersion: 1;
  source: 'hozo-friction-card';
  id: string;
  /** proposed until a human/owner changes it; sync never overwrites a non-proposed status. */
  status: string;
  frictionCardId: string;
  title: string;
  /** Sanitized aggregate only: never raw evidence/request ids/summaries/cwd/secrets. */
  rationale: string;
  trigger: string;
  executor: string;
  verifier: string[];
  notifier: string;
  degradation: string;
  alert: string;
  idempotency: string;
  owner: string;
  sourceSideEffect: string;
  confirmation: AutomationCandidateConfirmation;
  cardRefs: string[];
  risk: string;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationCandidateSync {
  dir: string;
  written: string[];
  unchanged: string[];
  retained: string[];
}

export function automationCandidateFileName(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+/, '').slice(0, 80) || 'automation-candidate';
  return safe + '-' + createHash('sha1').update(id).digest('hex').slice(0, 8) + '.json';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

export function isAutomationCandidate(value: unknown, expectedId?: string): value is AutomationCandidate {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const c = value as Record<string, any>;
  return c.schemaVersion === 1
    && c.source === 'hozo-friction-card'
    && typeof c.id === 'string' && c.id.length > 0
    && (expectedId === undefined || c.id === expectedId)
    && typeof c.status === 'string' && c.status.length > 0
    && typeof c.frictionCardId === 'string'
    && typeof c.title === 'string' && typeof c.rationale === 'string'
    && typeof c.trigger === 'string' && typeof c.executor === 'string'
    && isStringArray(c.verifier)
    && typeof c.notifier === 'string' && typeof c.degradation === 'string'
    && typeof c.alert === 'string' && typeof c.idempotency === 'string'
    && typeof c.owner === 'string' && typeof c.sourceSideEffect === 'string'
    && typeof c.confirmation === 'object' && c.confirmation !== null
    && typeof c.confirmation.required === 'boolean'
    && typeof c.confirmation.status === 'string' && typeof c.confirmation.reason === 'string'
    && isStringArray(c.cardRefs) && typeof c.risk === 'string'
    && typeof c.createdAt === 'string' && c.createdAt.length > 0
    && typeof c.updatedAt === 'string';
}

/** Build proposed automation candidates from a real Friction Card. No candidate is executed here. */
export function buildAutomationCandidates(card: FrictionCard, options: { at?: string } = {}): AutomationCandidate[] {
  if (card.kind !== 'repeated_fallback') return [];
  const category = card.id.split(':').pop();
  if (category !== 'attn_unready' && category !== 'frame_unready' && category !== 'outcome_unjudged') return [];
  const at = options.at ?? new Date().toISOString();
  const labels: Record<string, string> = {
    attn_unready: 'Judge/Prepare 未配置',
    frame_unready: '首装 Frame 未定义',
    outcome_unjudged: 'outcome 未被最终判定',
  };
  const rationale = 'Hozo Friction Card ' + card.id + ' 记录了观察窗口内 ' + card.frequency + ' 次最终回退（' + card.firstAt + ' 至 ' + card.lastAt + '）。本候选只使用聚合信息，不复制原始 evidence/request id。';
  const base = { schemaVersion: 1 as const, source: 'hozo-friction-card' as const, status: 'proposed', frictionCardId: card.id, rationale, createdAt: at, updatedAt: at };
  const watch: AutomationCandidate = {
    ...base, id: 'automation-candidate:' + card.id + ':fallback-watch',
    title: 'A_attn 就绪/回退只读巡检与告警（' + labels[category] + '）',
    trigger: 'daemon startup + friction scan cadence (at most every 15 minutes) / readiness state transition',
    executor: 'read attentionModelReadiness() and derived Friction Feed counts; no model call, no ledger/Frame/source write',
    verifier: ['unit fixtures for ready/unready and category detection', 'next-window friction scan shows no new final fallback of this category after the fix'],
    notifier: 'daemon log warning on state transition only; no user interruption or source write',
    degradation: 'unreadable readiness config => treat as not ready and keep the previous derived feed; log warning',
    alert: 'log a warning on ready/not-ready transition; never auto-release held or change config',
    idempotency: 'stable candidate id; state transition fingerprint; atomic derived writes',
    owner: 'A_attn', sourceSideEffect: 'none',
    confirmation: { required: false, status: 'autonomous', reason: 'internal read-only observability; no behavior/boundary/permission/source change' },
    cardRefs: ['dc-automation-pipeline', 'dc-hook-observability', 'dc-friction-as-signal'],
    risk: card.risk,
  };
  const executors: Record<string, string> = {
    attn_unready: 'owner updates attention.judge to a real provider/model/key (or explicitly configures both LLM stages) in hozo.config.json',
    frame_unready: 'owner defines a real Frame instead of the bootstrap placeholder',
    outcome_unjudged: 'verify why a final outcome allocation happened without a trusted judge and fix that path',
  };
  const restore: AutomationCandidate = {
    ...base, id: 'automation-candidate:' + card.id + ':restore-readiness',
    title: '恢复 A_attn 就绪（' + labels[category] + '）',
    trigger: 'owner decision; before the next real request needs A_attn',
    executor: executors[category],
    verifier: ['attentionModelReadiness() reports ready (and the Frame is defined / judge is trusted) without printing secrets', 'next-window friction scan shows no new final fallback of this category', 'held requests are released/archived explicitly, never automatically'],
    notifier: 'record the owner decision and verification in the Friction Card/outbox; no source write',
    degradation: 'if configuration is invalid, remain not ready and report it; never fall back to a mock as ready',
    alert: 'readiness/config error visible in log and derived feed',
    idempotency: 'one owner-approved configuration change; candidate id stable; no auto retry',
    owner: 'owner', sourceSideEffect: 'configuration only (provider/model/key/cost or Frame definition); no source authorization change',
    confirmation: { required: true, status: 'pending', reason: 'model provider/key/cost or Frame definition trade-off belongs to the owner' },
    cardRefs: ['dc-decision-first', 'dc-automation-pipeline', 'dc-hook-observability'],
    risk: card.risk + '；修改配置可能产生模型调用成本，未核实根因前也可能无效。',
  };
  return [watch, restore];
}

function readExistingCandidate(path: string, expectedId: string): AutomationCandidate {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isAutomationCandidate(parsed, expectedId)) throw new Error('invalid automation candidate outbox file: ' + path);
  return parsed;
}

/** Write proposed candidates only; a human-changed non-proposed status is preserved forever. */
export function syncAutomationCandidateOutbox(candidates: AutomationCandidate[], dir: string): AutomationCandidateSync {
  for (const candidate of candidates) {
    if (!isAutomationCandidate(candidate)) throw new Error('invalid automation candidate: ' + String((candidate as any)?.id));
  }
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  const unchanged: string[] = [];
  const current = new Set<string>();
  for (const candidate of candidates) {
    const fileName = automationCandidateFileName(candidate.id);
    current.add(fileName);
    const path = join(dir, fileName);
    let createdAt = candidate.createdAt;
    if (existsSync(path)) {
      const existing = readExistingCandidate(path, candidate.id);
      if (existing.status !== 'proposed') { unchanged.push(fileName); continue; }
      createdAt = existing.createdAt;
    }
    const next = { ...candidate, createdAt };
    const text = JSON.stringify(next, null, 2) + '\n';
    if (existsSync(path) && readFileSync(path, 'utf8') === text) { unchanged.push(fileName); continue; }
    writeTextAtomic(path, text);
    written.push(fileName);
  }
  const retained = readdirSync(dir).filter(name => name.endsWith('.json') && !current.has(name)).sort();
  return { dir, written, unchanged, retained };
}

export function listAutomationCandidates(dir: string): AutomationCandidate[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => name.endsWith('.json')).sort().map(name => {
    const path = join(dir, name);
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isAutomationCandidate(parsed)) throw new Error('invalid automation candidate outbox file: ' + path);
    return parsed;
  });
}
