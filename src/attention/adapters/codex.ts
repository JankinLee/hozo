import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AttentionRequest } from '../core/types.js';

export interface CodexReadResult {
  requests: AttentionRequest[];
  cursor: Record<string, number>;
  warnings: string[];
}

function listFiles(root: string): string[] {
  try {
    const out: string[] = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const full = join(root, entry.name);
      if (entry.isDirectory()) out.push(...listFiles(full));
      else if (entry.name.endsWith('.jsonl')) out.push(full);
    }
    return out;
  } catch {
    return [];
  }
}

function textOf(payload: Record<string, unknown>): string {
  const content = payload.content;
  if (!Array.isArray(content)) return '';
  return content
    .map(c => (c && typeof c === 'object' ? String((c as Record<string, unknown>).text ?? '') : ''))
    .join('');
}

function short(text: string, max = 400): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max) + '…' : clean;
}

export interface CodexReadOptions {
  maxFiles?: number;
  backfill?: boolean;
}

export function readCodex(root: string, cursor: Record<string, number>, opts: CodexReadOptions = {}): CodexReadResult {
  const backfill = opts.backfill === true;
  const maxFiles = opts.maxFiles ?? (backfill ? Number.POSITIVE_INFINITY : 5);
  const files = listFiles(root)
    .map(f => ({ f, mtime: statSync(f).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, maxFiles)
    .map(x => x.f);

  const requests: AttentionRequest[] = [];
  const next: Record<string, number> = { ...cursor };
  const warnings: string[] = [];

  for (const file of files) {
    let lines: string[] = [];
    try {
      lines = readFileSync(file, 'utf8').split('\n');
    } catch {
      warnings.push('cannot read ' + file);
      continue;
    }
    const effective = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
    const known = Object.prototype.hasOwnProperty.call(next, file);
    if (!known && !backfill) {
      next[file] = effective;
      continue;
    }
    let start = known ? next[file] : 0;
    if (start > effective) start = 0;
    let sessionId = 'unknown';
    let lastText = '';

    for (let i = start; i < effective; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        warnings.push('bad json at ' + file + ' line ' + (i + 1));
        continue;
      }

      const payload = (obj.payload ?? {}) as Record<string, unknown>;
      if (obj.type === 'session_meta' && typeof payload.session_id === 'string') {
        sessionId = payload.session_id;
      }
      if (obj.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') {
        const text = textOf(payload);
        if (text) lastText = text;
      }
      if (obj.type !== 'event_msg') continue;
      if (payload.type !== 'task_complete' && payload.type !== 'turn_aborted') continue;

      const turnId = typeof payload.turn_id === 'string' ? payload.turn_id : String(i);
      const aborted = payload.type === 'turn_aborted';
      const lastAgent = typeof payload.last_agent_message === 'string' ? payload.last_agent_message : '';
      const summary = short(lastAgent || lastText || (aborted ? 'Codex 回合中止' : 'Codex 任务完成'));
      requests.push({
        id: 'codex:' + sessionId + ':' + turnId + (aborted ? ':aborted' : ':complete'),
        source: 'codex',
        summary,
        class: aborted ? 'signal' : 'outcome',
        priority: aborted ? 2 : 1,
        kind: aborted ? 'error' : 'status',
        receivedAt: new Date().toISOString(),
        evidenceRefs: [file + '#L' + (i + 1)],
        provenance: 'agent_output',
      });
    }

    next[file] = effective;
  }

  return { requests, cursor: next, warnings };
}
