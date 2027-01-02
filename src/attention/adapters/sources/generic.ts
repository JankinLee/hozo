import { readFileSync } from 'node:fs';
import type { AttentionRequest, RequestClass } from '../../core/types.js';
import { normalizeSourceOptions } from '../../core/source-options.js';
import { completeJsonlLines } from './jsonl-lines.js';

export type GenericAdapter = 'json_array' | 'jsonl';

export interface GenericConfig {
  adapter: GenericAdapter;
  key: string;
  fields?: { summary?: string; status?: string; kind?: string; options?: string };
  /** Reply-capable sources keep each request addressable (no merge). */
  noMerge?: boolean;
}

export interface GenericCursor {
  items: Record<string, string>;
  lines: Record<string, number>;
  baseline?: boolean;
}

export interface GenericReadResult {
  requests: AttentionRequest[];
  cursor: GenericCursor;
  warnings: string[];
}

function short(text: string, max = 400): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max) + '…' : clean;
}

function classify(status: string): { cls: RequestClass; kind: 'decision' | 'task' | 'status' | 'error'; priority: number } {
  const s = status.toLowerCase();
  if (/fail|error|blocked|interrupt|abort/.test(s)) return { cls: 'decide', kind: 'decision', priority: 2 };
  if (/complete|done|success|finish/.test(s)) return { cls: 'outcome', kind: 'status', priority: 1 };
  return { cls: 'signal', kind: 'task', priority: 1 };
}

/** AgentOS transient statuses are not attention requests: only interrupted dispatches need a decision. */
function decisionActionable(sourceId: string, status: string): boolean {
  return sourceId !== 'agentos' || status.trim().toLowerCase() === 'interrupted';
}

function toRequest(sourceId: string, item: Record<string, unknown>, cfg: GenericConfig, path: string, key: string): AttentionRequest {
  const status = cfg.fields?.status ? String(item[cfg.fields.status] ?? '') : '';
  const raw = cfg.fields?.summary ? item[cfg.fields.summary] : undefined;
  const summary = short(typeof raw === 'string' ? raw : JSON.stringify(item));
  // Structured choices are an explicit source contract (Source Bridge). They only become clickable
  // when the Owner configures a reply channel; otherwise they remain inert request data.
  const rawOptions = cfg.fields?.options ? item[cfg.fields.options] : item.options;
  const options = normalizeSourceOptions(rawOptions);
  const { cls, kind, priority } = classify(status);
  // E1: only whitelisted scalar source facts travel with the request (never instruction/token/capsule).
  // AgentOS collaboration-inbox rows use dispatchId + status (pending|interrupted|resuming); only
  // interrupted rows are ingested and shown read-only as handoff items (agentos-decision.ts).
  const sourceRef: Record<string, unknown> = { dispatchId: key };
  if (status) sourceRef.status = short(status, 100);
  return {
    id: sourceId + ':' + key + ':' + status,
    source: sourceId,
    summary,
    class: cls,
    priority,
    kind,
    receivedAt: new Date().toISOString(),
    evidenceRefs: [path + '#' + key],
    provenance: 'agent_output',
    sourceRef,
    ...(options ? { options } : {}),
    ...(options || cfg.noMerge === true ? { noMerge: true } : {}),
  };
}

export function readJsonArray(
  sourceId: string,
  path: string,
  cfg: GenericConfig,
  cursor: GenericCursor,
  opts: { backfill?: boolean } = {},
): GenericReadResult {
  const backfill = opts.backfill === true;
  const data = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as unknown;
  if (!Array.isArray(data)) throw new Error('json_array source is not an array: ' + path);
  const items = { ...(cursor.items ?? {}) };
  const baseline = cursor.baseline !== true && Object.keys(items).length === 0 && !backfill;
  const requests: AttentionRequest[] = [];
  const warnings: string[] = [];

  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const key = String(item[cfg.key] ?? '');
    if (!key) {
      warnings.push('item missing key ' + cfg.key);
      continue;
    }
    const status = cfg.fields?.status ? String(item[cfg.fields.status] ?? '') : '';
    const version = String(item.lastAttemptAt ?? item.updatedAt ?? status);
    const itemKey = key + ':' + status;
    if (items[itemKey] === version) continue;
    items[itemKey] = version;
    if (baseline) continue;
    if (!decisionActionable(sourceId, status)) continue;
    requests.push(toRequest(sourceId, item, cfg, path, key));
  }

  return { requests, cursor: { items, lines: cursor.lines ?? {}, baseline: true }, warnings };
}

export function readJsonlSourceFile(
  sourceId: string,
  path: string,
  cfg: GenericConfig,
  cursor: GenericCursor,
  opts: { backfill?: boolean } = {},
): GenericReadResult {
  const backfill = opts.backfill === true;
  const { lines, effective } = completeJsonlLines(readFileSync(path, 'utf8'));
  const known = Object.prototype.hasOwnProperty.call(cursor.lines ?? {}, path);
  if (!known && !backfill) {
    return { requests: [], cursor: { items: cursor.items ?? {}, lines: { ...(cursor.lines ?? {}), [path]: effective } }, warnings: [] };
  }
  const start = known ? cursor.lines[path] : 0;
  const requests: AttentionRequest[] = [];
  const warnings: string[] = [];
  let stopAt: number | undefined;
  for (let i = start; i < effective; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const item = JSON.parse(line) as Record<string, unknown>;
      const key = String(item[cfg.key] ?? '');
      if (!key) { warnings.push('line ' + (i + 1) + ' missing key'); stopAt = i; break; }
      const req = toRequest(sourceId, item, cfg, path, key);
      if (decisionActionable(sourceId, cfg.fields?.status ? String(item[cfg.fields.status] ?? '') : '')) requests.push(req);
    } catch {
      warnings.push('bad json at ' + path + ' line ' + (i + 1));
      stopAt = i;
      break;
    }
  }
  return { requests, cursor: { items: cursor.items ?? {}, lines: { ...(cursor.lines ?? {}), [path]: stopAt ?? effective } }, warnings };
}
