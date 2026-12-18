import { ToolRegistry } from '../tools/registry.js';
import { bm25Rank } from '../memory/search.js';
import { parseGoals, packSummaryForGoal } from './pack.js';
import type { Ledger } from './ledger.js';
import type { AttentionRequest, Frame } from './core/types.js';
import { deriveMemories, recallForRequest, renderMemoryEvidence } from './autonomy-memory.js';
import { memoryEnabled, recordMemoryExposure } from './autonomy-decision.js';

export interface AttentionToolContext {
  frame: Frame;
  request?: AttentionRequest;
  ledger?: Ledger;
}

function clip(value: unknown, max = 3000): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > max ? text.slice(0, max) + "…" : text;
}

export function frameContext(frame: Frame) {
  const goal = Array.isArray(frame.goal) ? frame.goal.slice(0, 3) : [];
  return {
    domain: frame.domain,
    version: frame.version,
    goal,
    inScope: frame.inScope,
    outOfScope: frame.outOfScope,
    never: frame.never,
    oracle: frame.raw?.oracle ?? null,
    windows: frame.windows,
    budget: frame.budget ?? {},
  };
}

export function similarRequests(summary: string, ledger?: Ledger, limit = 5) {
  if (!ledger) return [];
  const events = ledger.all();
  const allocations = new Map<string, any>();
  for (const e of events) {
    if (e.kind === 'allocation') for (const id of e.allocation.requestIds) allocations.set(id, e.allocation);
  }
  const received = events.filter((e): e is Extract<typeof e, { kind: 'request_received' }> => e.kind === 'request_received');
  // Reuse the memory search tokenizer/BM25 core (Chinese per-char tokens); no vector store.
  return bm25Rank(received, summary, e => e.request.summary ?? '', limit).map(({ entry: e }) => {
    const a = allocations.get(e.request.id);
    return { requestId: e.request.id, summary: e.request.summary, class: e.request.class, priority: e.request.priority, form: a?.form, disposition: a?.disposition };
  });
}

export function packSummary(frame: Frame) {
  const goal = parseGoals(frame)[0];
  if (!goal) return null;
  return packSummaryForGoal(goal) ?? null;
}

export function attentionContext(ctx: AttentionToolContext): string {
  const f = ctx.frame;
  const lines = [
    `FRAME ${f.domain} v${f.version} · ${f.status}`,
    `GOAL ${(f.goal || []).slice(0, 3).map(g => typeof g === 'string' ? g : (g && typeof g === 'object' ? String((g as Record<string, unknown>).text ?? JSON.stringify(g)) + ((g as Record<string, unknown>).doneWhen ? ' — ' + String((g as Record<string, unknown>).doneWhen) : '') : String(g))).join(' | ')}`,
    `IN SCOPE ${JSON.stringify(f.inScope).slice(0, 300)}`,
    `OUT ${JSON.stringify(f.outOfScope).slice(0, 200)}`,
    `NEVER ${JSON.stringify(f.never).slice(0, 200)}`,
    `WINDOWS ${JSON.stringify(f.windows).slice(0, 300)}`,
  ];
  const pack = packSummary(f);
  if (pack) lines.push(`PACK ${pack.goalId} · ${pack.state} · changed ${pack.changed} · open ${pack.open}`);
  if (ctx.request) {
    lines.push(`REQUEST ${ctx.request.id} · ${ctx.request.class || '?'} · ${ctx.request.summary}`);
    const similar = similarRequests(ctx.request.summary, ctx.ledger, 3);
    if (similar.length) lines.push('SIMILAR ' + similar.map(s => `${s.requestId}:${s.class}/${s.form || '?'}`).join(' | '));
  }
  return lines.join('\n').slice(0, 1800);
}

export function buildAttentionToolRegistry(ctx: AttentionToolContext): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register({
    name: "frame_context",
    description: "Read the current attention frame: goal, scope, never, oracle, windows, budget. Read-only.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    isReadOnly: true,
    maxResultChars: 3000,
    execute: async () => clip(frameContext(ctx.frame)),
  });
  registry.register({
    name: "ledger_similar",
    description: "Find prior requests similar to a summary, with their allocation form/disposition. Read-only.",
    parameters: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"], additionalProperties: false },
    isReadOnly: true,
    maxResultChars: 3000,
    execute: async (input: { summary?: string }) => clip(similarRequests(String(input.summary ?? ctx.request?.summary ?? ''), ctx.ledger)),
  });
  if (memoryEnabled()) registry.register({
    name: "memory_recall",
    description: "Recall prior user-action memory evidence relevant to the current request. Read-only; evidence only, not rules.",
    parameters: { type: "object", properties: { summary: { type: "string" }, limit: { type: "number" } }, additionalProperties: false },
    isReadOnly: true,
    maxResultChars: 1800,
    execute: async (input: { summary?: string; limit?: number }) => {
      if (!memoryEnabled()) return 'memory disabled';
      if (!ctx.ledger || !ctx.request) return 'no memory context available';
      const now = new Date();
      const events = ctx.ledger.all();
      const memories = deriveMemories(events, now);
      const request: AttentionRequest = input.summary ? { ...ctx.request, summary: String(input.summary) } : ctx.request;
      const limit = Math.max(1, Math.min(5, Math.floor(Number(input.limit ?? 3)) || 3));
      const recalled = recallForRequest({ request, events, memories, now, limit, frame: ctx.frame });
      if (recalled.length === 0) return 'no relevant memory';
      recordMemoryExposure(ctx.ledger, ctx.request.id, 'recall', recalled.map(memory => memory.id), now);
      return clip(renderMemoryEvidence(recalled, 1600), 1800);
    },
  });
  registry.register({
    name: "pack_summary",
    description: "Read the current goal pack summary. Read-only.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    isReadOnly: true,
    maxResultChars: 1500,
    execute: async () => clip(packSummary(ctx.frame)),
  });
  return registry;
}
