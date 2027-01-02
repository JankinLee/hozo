import type { AttentionRequest } from '../core/types.js';
import type { SourceConfig } from '../infrastructure/sources.js';
import { readCodex } from '../adapters/sources/codex.js';
import { readClaude } from '../adapters/sources/claude.js';
import { readJsonArray, readJsonlSourceFile, type GenericConfig, type GenericCursor } from '../adapters/sources/generic.js';

export interface PullResult {
  requests: AttentionRequest[];
  cursor: unknown;
  warnings: string[];
}

export function pullSource(id: string, src: SourceConfig, cursor: unknown, opts: { backfill?: boolean } = {}): PullResult {
  const path = src.paths[0];
  if (!path) throw new Error('source has no path: ' + id);

  if (id === 'codex') {
    const r = readCodex(path, (cursor as Record<string, number>) ?? {}, { backfill: opts.backfill });
    return { requests: r.requests, cursor: r.cursor, warnings: r.warnings };
  }
  if (id === 'claude') {
    const r = readClaude(path, (cursor as Record<string, number>) ?? {}, { backfill: opts.backfill });
    return { requests: r.requests, cursor: r.cursor, warnings: r.warnings };
  }
  if (src.adapter) {
    const cfg: GenericConfig = { adapter: src.adapter, key: src.key ?? 'id', fields: src.fields, ...(src.reply ? { noMerge: true } : {}) };
    const gc = (cursor as GenericCursor) ?? { items: {}, lines: {} };
    const r = src.adapter === 'json_array'
      ? readJsonArray(id, path, cfg, gc, { backfill: opts.backfill })
      : readJsonlSourceFile(id, path, cfg, gc, { backfill: opts.backfill });
    return { requests: r.requests, cursor: r.cursor, warnings: r.warnings };
  }
  throw new Error('no pull adapter for source: ' + id);
}
