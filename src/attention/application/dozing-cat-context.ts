import type { AttentionRequest } from '../core/types.js';
import { getDozingCatCard, type DozingCatCard } from './dozing-cat-library.js';

/** Trigger keywords are deliberately small and source-agnostic. Selection reads only whitelisted request fields. */
const CARD_KEYWORDS: Record<string, string[]> = {
  'dc-decision-first': ['decision', 'decide', '决策', '拍板', '取舍', '选项', '方案', 'tradeoff'],
  'dc-agent-permission-system': ['permission', 'permissionrequest', 'approval', 'approve', 'allow', 'deny', '权限', '授权', '审批', '允许', '拒绝', 'grant', 'tool', '工具'],
  'dc-automation-pipeline': ['automation', 'trigger', 'verifier', 'notifier', 'pipeline', 'cron', 'retry', '自动化', '触发器', '定时', '巡检', '重试'],
  'dc-workflow-sedimentation': ['workflow', 'sedimentation', 'repeat', '流程', '沉淀', '固化', '重复'],
  'dc-friction-as-signal': ['friction', 'failure', 'failed', 'regression', 'flaky', '摩擦', '失败', '复发', '回归'],
  'dc-hook-observability': ['hook', 'observability', 'lint', 'verification', 'verify', 'test', '校验', '测试', '观测'],
  'dc-agent-deployment': ['deployment', 'deploy', 'schedule', 'crash', 'recovery', 'idempotent', '部署', '调度', '持久', '恢复', '幂等', '重启'],
};

function clip(text: string, max: number): string {
  // Bound the work before whitespace normalization on huge source fields.
  const head = text.length > max * 4 ? text.slice(0, max * 4) : text;
  const flat = head.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, Math.max(0, max - 1)) + '…' : flat;
}

function matchesKeyword(text: string, keyword: string): boolean {
  const k = keyword.toLowerCase();
  // ASCII terms use word-ish boundaries (allow plural -s) so 'latest' does not match 'test'.
  if (/^[a-z0-9_-]+$/.test(k)) {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(^|[^a-z0-9])' + escaped + '(s)?([^a-z0-9]|$)').test(text);
  }
  return text.includes(k);
}

function sourceText(sourceRef: AttentionRequest['sourceRef']): string[] {
  if (!sourceRef || typeof sourceRef !== 'object') return [];
  const out: string[] = [];
  for (const key of ['toolName', 'status', 'hookEventName', 'origin'] as const) {
    const value = (sourceRef as Record<string, unknown>)[key];
    if (typeof value === 'string') out.push(value);
  }
  const questions = Array.isArray(sourceRef.questions) ? sourceRef.questions : [];
  for (const raw of questions.slice(0, 8)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const q = raw as Record<string, unknown>;
    for (const key of ['header', 'question', 'detail'] as const) if (typeof q[key] === 'string') out.push(q[key] as string);
    const options = Array.isArray(q.options) ? q.options : [];
    for (const rawOption of options.slice(0, 8)) {
      if (!rawOption || typeof rawOption !== 'object' || Array.isArray(rawOption)) continue;
      const o = rawOption as Record<string, unknown>;
      for (const key of ['label', 'description'] as const) if (typeof o[key] === 'string') out.push(o[key] as string);
    }
  }
  return out;
}

function requestSelectionText(request: AttentionRequest): string {
  const parts: string[] = [];
  const push = (value: unknown, max = 400) => { if (typeof value === 'string' && value.length > 0) parts.push(clip(value, max)); };
  push(request.summary);
  push(request.class, 40);
  push(request.kind, 40);
  push(request.rootCause);
  push(request.oracle);
  for (const list of [request.scope, request.grounds?.analyzed, request.grounds?.impacts, request.evidenceRefs]) {
    if (Array.isArray(list)) for (const value of list.slice(0, 12)) push(value, 240);
  }
  for (const value of sourceText(request.sourceRef).slice(0, 40)) push(value, 240);
  // Selection only; every field is clipped before join so huge source text costs bounded work.
  return parts.join('\n').toLowerCase().slice(0, 8000);
}

/** Deterministic, bounded card selection: positive keyword score, highest first, id as stable tie-break. */
export function selectDozingCatCardsForRequest(request: AttentionRequest, maxCards = 1): DozingCatCard[] {
  const text = requestSelectionText(request);
  const limit = Number.isFinite(maxCards) ? Math.max(0, Math.min(3, Math.floor(maxCards))) : 1;
  if (limit === 0) return [];
  const scored: Array<{ card: DozingCatCard; score: number }> = [];
  for (const [id, keywords] of Object.entries(CARD_KEYWORDS)) {
    const card = getDozingCatCard(id);
    if (!card) continue;
    let score = keywords.reduce((n, keyword) => n + (matchesKeyword(text, keyword) ? 1 : 0), 0);
    if (card.id === 'dc-decision-first' && request.class === 'decide') score += 1;
    if (score > 0) scored.push({ card, score });
  }
  scored.sort((a, b) => b.score - a.score || a.card.id.localeCompare(b.card.id));
  return scored.slice(0, limit).map(item => item.card);
}

/** Read-only references only: no full wiki page, no user memory, no instructions or authority grant. */
export function buildDozingCatCardBlock(cards: DozingCatCard[]): string {
  return cards.map(card => {
    const header = '[' + card.id + '] ' + card.kind + ' · ' + card.source.maturity + (card.source.sourceStatus ? ' · ' + card.source.sourceStatus : '') + ' · Dozing-cat ' + card.source.path;
    return [
      header,
      'summary: ' + clip(card.summary, 200),
      'use: ' + clip(card.useWhen[0] ?? '', 90) + ' | avoid: ' + clip(card.dontUseWhen[0] ?? '', 90),
      'constraints: ' + clip(card.constraints.slice(0, 2).join(' | '), 180),
    ].join('\n');
  }).join('\n\n');
}

export interface DozingCatContext { cards: DozingCatCard[]; block: string; }

export function buildDozingCatContextForRequest(request: AttentionRequest, maxCards = 1): DozingCatContext {
  const cards = selectDozingCatCardsForRequest(request, maxCards);
  return { cards, block: buildDozingCatCardBlock(cards) };
}
