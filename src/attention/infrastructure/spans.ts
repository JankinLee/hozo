import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { stateDir } from './home.js';
import type { AttentionRequest, Frame, StageContextAudit } from '../core/types.js';

export type JudgeEngine = 'runtime' | 'direct' | 'rule';
export type JudgeErrorKind = 'auth' | 'rate_limit' | 'timeout' | 'network' | 'schema' | 'provider' | 'unknown';

export function classifyJudgeError(message: string): JudgeErrorKind {
  if (/401|403|unauthor|auth|api.?key|invalid key/i.test(message)) return 'auth';
  if (/429|rate.?limit|quota|too many/i.test(message)) return 'rate_limit';
  if (/timeout|timed out|ETIMEDOUT|aborted|abort/i.test(message)) return 'timeout';
  if (/ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket/i.test(message)) return 'network';
  if (/json|schema|zod|parse|invalid output/i.test(message)) return 'schema';
  if (/50[0-9]|server|overload|provider/i.test(message)) return 'provider';
  return 'unknown';
}

export interface JudgeSpan {
  at: string;
  requestId: string;
  stage: 'judge';
  engine: JudgeEngine;
  provider: string;
  modelId: string;
  classification: string;
  form: string;
  confidence?: number;
  error?: string;
  errorKind?: JudgeErrorKind;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
  costKnown?: boolean;
  cutHash: string;
  /** Successful runtime stop reason (normally 'completed'). */
  stopReason?: string;
  /** When the runtime attempt failed and direct fallback ran: failed runtime trace/stopReason/error. */
  runtimeTraceId?: string;
  runtimeStopReason?: string;
  runtimeError?: string;
  /** Runtime-attempt portion included in inputTokens/outputTokens/cost on a fallback span. */
  runtimeInputTokens?: number;
  runtimeOutputTokens?: number;
  /** True when the recorded tokens are only a lower bound (runtime failed mid-step); costKnown is then false. */
  usageIncomplete?: boolean;
  traceId?: string;
  fallback?: string;
  /** ContextPack audit manifest used for this judge call (section budgets/lengths/hashes; no prompt text). */
  context?: StageContextAudit;
}

export function judgeSpanPath(): string {
  return stateDir() + '/judge-spans.jsonl';
}

export function cutHashFor(request: AttentionRequest, frame: Frame): string {
  const payload = JSON.stringify({
    frame: frame.domain + '@' + frame.version,
    summary: (request.summary ?? "").trim().toLowerCase(),
    class: request.class,
    priority: request.priority,
  });
  return createHash('sha1').update(payload).digest('hex').slice(0, 12);
}

export function appendJudgeSpan(span: JudgeSpan): void {
  const path = judgeSpanPath();
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(span) + "\n");
}

export type StageSpanStage = 'prepare' | 'transform';

/** Per-stage LLM attempt telemetry (prepare/transform); judge spans stay in judge-spans.jsonl. */
export interface AttentionStageSpan {
  at: string;
  stage: StageSpanStage;
  requestId?: string;
  engine: JudgeEngine;
  provider: string;
  modelId: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cost: number;
  costKnown: boolean;
  traceId?: string;
  stopReason?: string;
  runtimeTraceId?: string;
  runtimeStopReason?: string;
  runtimeError?: string;
  runtimeInputTokens?: number;
  runtimeOutputTokens?: number;
  /** True when the recorded tokens are only a lower bound; never counted in knownCost. */
  usageIncomplete?: boolean;
  fallback?: string;
  error?: string;
  errorKind?: JudgeErrorKind;
  /** ContextPack audit manifest used for this stage attempt (no prompt text). */
  context?: StageContextAudit;
}

export function stageSpanPath(): string {
  return stateDir() + '/stage-spans.jsonl';
}

export function appendStageSpan(span: AttentionStageSpan): void {
  const path = stageSpanPath();
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(span) + "\n");
}

export function readStageSpans(limit = 50): AttentionStageSpan[] {
  const path = stageSpanPath();
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  const spans: AttentionStageSpan[] = [];
  for (const line of lines.slice(-Math.max(1, limit))) {
    try { spans.push(JSON.parse(line) as AttentionStageSpan); } catch { /* skip malformed lines */ }
  }
  return spans;
}


export interface JudgeSummary {
  total: number;
  p50Latency: number;
  p95Latency: number;
  /** Sum of cost for spans whose costKnown is not false (legacy spans without the flag count as known). */
  totalCost: number;
  /** Sum of cost for spans whose costKnown is not false; same as totalCost (unknown-priced calls are excluded). */
  knownCost: number;
  /** Number of spans whose costKnown is false. They are excluded from knownCost. */
  unknownCost: number;
  errors: number;
  errorRate: number;
  recentErrorRate: number;
  priorErrorRate: number;
  errorRateDelta: number;
  errorKinds: Record<string, number>;
  costTrend: Array<number | null>;
  fallback: number;
  unstableGroups: number;
  divergenceGroups: number;
  cutGroups: number;
  stableGroups: number;
  stabilityRate: number;
}

export function summarizeJudgeSpans(spans: JudgeSpan[]): JudgeSummary {
  const sorted = [...spans].sort((a, b) => a.latencyMs - b.latencyMs);
  const at = (p: number) => sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))].latencyMs;
  const groups = new Map<string, JudgeSpan[]>();
  for (const span of spans) {
    const list = groups.get(span.cutHash) ?? [];
    list.push(span);
    groups.set(span.cutHash, list);
  }
  const errors = spans.filter(s => Boolean(s.error)).length;
  const recent = spans.slice(-10);
  const prior = spans.slice(-20, -10);
  const rate = (list: JudgeSpan[]) => list.length ? list.filter(s => Boolean(s.error)).length / list.length : 0;
  const recentErrorRate = rate(recent);
  const priorErrorRate = rate(prior);
  const errorKinds: Record<string, number> = {};
  for (const span of spans) if (span.error) errorKinds[span.errorKind ?? 'unknown'] = (errorKinds[span.errorKind ?? 'unknown'] ?? 0) + 1;
  let unstableGroups = 0;
  let divergenceGroups = 0;
  for (const list of groups.values()) {
    const outcomes = new Set(list.map(s => s.classification + '/' + s.form));
    if (outcomes.size > 1) unstableGroups++;
    const rule = list.filter(s => s.engine === 'rule');
    const llm = list.filter(s => s.engine !== 'rule');
    if (rule.length > 0 && llm.length > 0) {
      const ruleOutcome = rule.map(s => s.classification + '/' + s.form);
      const llmOutcome = llm.map(s => s.classification + '/' + s.form);
      if (ruleOutcome.some(v => !llmOutcome.includes(v))) divergenceGroups++;
    }
  }
  const cutGroups = groups.size;
  const stableGroups = cutGroups - unstableGroups;
  const stabilityRate = cutGroups ? stableGroups / cutGroups : 1;
  const known = spans.filter(s => s.costKnown !== false);
  const knownCost = known.reduce((n, s) => n + (Number(s.cost) || 0), 0);
  const unknownCost = spans.length - known.length;
  return {
    total: spans.length,
    p50Latency: at(0.5),
    p95Latency: at(0.95),
    totalCost: knownCost,
    knownCost,
    unknownCost,
    errors,
    errorRate: spans.length ? errors / spans.length : 0,
    recentErrorRate,
    priorErrorRate,
    errorRateDelta: recentErrorRate - priorErrorRate,
    errorKinds,
    costTrend: spans.slice(-12).map(s => s.costKnown === false ? null : (Number(s.cost) || 0)),
    fallback: spans.filter(s => Boolean(s.fallback)).length,
    unstableGroups,
    divergenceGroups,
    cutGroups,
    stableGroups,
    stabilityRate,
  };
}

export interface JudgeSpanFile {
  spans: JudgeSpan[];
  lines: number;
  badLines: number;
  firstAt: string | null;
  lastAt: string | null;
}

/** Read the whole chronological span log (file order). Missing files are an empty log, not an error. */
function isJudgeSpan(value: unknown): value is JudgeSpan {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  return s.stage === 'judge'
    && typeof s.at === 'string' && Number.isFinite(Date.parse(s.at))
    && typeof s.requestId === 'string' && s.requestId.length > 0
    && typeof s.engine === 'string' && s.engine.length > 0
    && typeof s.provider === 'string' && typeof s.modelId === 'string'
    && typeof s.classification === 'string' && typeof s.form === 'string'
    && typeof s.latencyMs === 'number' && Number.isFinite(s.latencyMs)
    && typeof s.inputTokens === 'number' && Number.isFinite(s.inputTokens)
    && typeof s.outputTokens === 'number' && Number.isFinite(s.outputTokens)
    && typeof s.cost === 'number' && Number.isFinite(s.cost)
    && typeof s.cutHash === 'string'
    && (s.costKnown === undefined || typeof s.costKnown === 'boolean');
}

export function readJudgeSpanFile(): JudgeSpanFile {
  const path = judgeSpanPath();
  if (!existsSync(path)) return { spans: [], lines: 0, badLines: 0, firstAt: null, lastAt: null };
  let raw = '';
  try { raw = readFileSync(path, 'utf8'); } catch { return { spans: [], lines: 0, badLines: 0, firstAt: null, lastAt: null }; }
  const rawLines = raw.split('\n').filter(line => line.trim().length > 0);
  const spans: JudgeSpan[] = [];
  let badLines = 0;
  for (const line of rawLines) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isJudgeSpan(parsed)) { badLines++; continue; }
      spans.push(parsed);
    } catch { badLines++; }
  }
  const times = spans.map(s => Date.parse(String(s.at ?? ''))).filter(Number.isFinite);
  return {
    spans,
    lines: rawLines.length,
    badLines,
    firstAt: times.length ? new Date(Math.min(...times)).toISOString() : null,
    lastAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
  };
}

export function readJudgeSpans(limit = 20): JudgeSpan[] {
  const path = judgeSpanPath();
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  const spans: JudgeSpan[] = [];
  for (const line of lines.slice(-Math.max(1, limit))) {
    try { spans.push(JSON.parse(line) as JudgeSpan); } catch {}
  }
  return spans;
}
