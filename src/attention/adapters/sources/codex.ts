import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AttentionRequest } from '../../core/types.js';
import { completeJsonlLines } from './jsonl-lines.js';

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
    let effective = 0;
    try {
      const complete = completeJsonlLines(readFileSync(file, 'utf8'));
      lines = complete.lines;
      effective = complete.effective;
    } catch {
      warnings.push('cannot read ' + file);
      continue;
    }
    const known = Object.prototype.hasOwnProperty.call(next, file);
    if (!known && !backfill) {
      next[file] = effective;
      continue;
    }
    let start = known ? next[file] : 0;
    if (start > effective) start = 0;
    // Recover session identity from earlier consumed lines (session_meta is normally line 1);
    // incremental reads start past it and must still archive/sweep as the same source session.
    let sessionId = 'unknown';
    let threadId = '';
    for (let i = 0; i < start; i++) {
      const prior = lines[i].trim();
      if (!prior) continue;
      try {
        const obj = JSON.parse(prior) as Record<string, unknown>;
        const payload = (obj.payload ?? {}) as Record<string, unknown>;
        if (obj.type === 'session_meta') {
          // 0.179.0 rollout session_meta carries both session_id and id (the app-server thread id).
          // Recover both so incremental reads and the reply target mapping stay stable.
          if (typeof payload.session_id === 'string') sessionId = payload.session_id;
          if (typeof payload.id === 'string' && payload.id.length > 0) threadId = payload.id;
          if (sessionId !== 'unknown') break;
        }
      } catch { /* already-consumed lines were parsed on the earlier read */ }
    }
    let lastText = '';
    let malformedAt: number | undefined;

    for (let i = start; i < effective; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        warnings.push('bad json at ' + file + ' line ' + (i + 1));
        malformedAt = i;
        break;
      }

      const payload = (obj.payload ?? {}) as Record<string, unknown>;
      if (obj.type === 'session_meta') {
        if (typeof payload.session_id === 'string') sessionId = payload.session_id;
        // The real Codex 0.179.0 rollout stores the app-server thread id in payload.id. Older
        // formats without it keep threadId empty; replies then need the attacher's unique mapping.
        if (typeof payload.id === 'string' && payload.id.length > 0) threadId = payload.id;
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
        sourceRef: {
          sessionId,
          ...(threadId ? { threadId } : {}),
          origin: 'transcript-turn-end',
          turnId,
          transcriptEvent: aborted ? 'turn_aborted' : 'task_complete',
        },
      });
    }

    next[file] = malformedAt ?? effective;
  }

  return { requests, cursor: next, warnings };
}
