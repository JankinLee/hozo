import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AttentionRequest } from '../../core/types.js';
import { completeJsonlLines } from './jsonl-lines.js';

export interface ClaudeReadResult {
  requests: AttentionRequest[];
  cursor: Record<string, number>;
  warnings: string[];
}

function listFiles(root: string): string[] {
  try {
    const out: string[] = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const full = join(root, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'subagents') continue;
        out.push(...listFiles(full));
      } else if (entry.name.endsWith('.jsonl')) {
        out.push(full);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function short(text: string, max = 400): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max) + '…' : clean;
}

function textOf(message: Record<string, unknown>): string {
  const content = message.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(c => c && typeof c === 'object' && (c as Record<string, unknown>).type === 'text')
    .map(c => String((c as Record<string, unknown>).text ?? ''))
    .join(' ')
    .trim();
}

function approvalOf(message: Record<string, unknown>): string | null {
  const content = message.content;
  if (!Array.isArray(content)) return null;
  const call = content.find(c => c && typeof c === 'object' && (c as Record<string, unknown>).type === 'tool_use' && String((c as Record<string, unknown>).name ?? '').includes('request_approval'));
  if (!call) return null;
  return short(JSON.stringify((call as Record<string, unknown>).input ?? {}), 200);
}

const ASK_RE = /(需要你(拍板|确认|决定)|请你(确认|批准|选择|决定)|请人工确认|等你回复|回我一句|要不要我|是否同意|是否采用)/;

export interface ClaudeReadOptions {
  maxFiles?: number;
  maxRequests?: number;
  backfill?: boolean;
  seenIds?: Set<string>;
}

export function readClaude(root: string, cursor: Record<string, number>, opts: ClaudeReadOptions = {}): ClaudeReadResult {
  const backfill = opts.backfill === true;
  const pendingCursor = Object.values(cursor).some(value => value < 0);
  const maxFiles = opts.maxFiles ?? (backfill || pendingCursor ? Number.POSITIVE_INFINITY : 3);
  const maxRequests = opts.maxRequests ?? Number.POSITIVE_INFINITY;
  const already = opts.seenIds ?? new Set<string>();
  const files = listFiles(root)
    .map(f => ({ f, mtime: statSync(f).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, maxFiles)
    .map(x => x.f);

  const requests: AttentionRequest[] = [];
  const next: Record<string, number> = { ...cursor };
  const warnings: string[] = [];
  const seen = new Set<string>();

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
    let start = known ? Math.max(0, next[file]) : 0;
    if (start > effective) start = 0;

    let stoppedAt: number | undefined;
    let malformedAt: number | undefined;
    for (let i = start; i < effective; i++) {
      if (requests.length >= maxRequests) { stoppedAt = i; break; }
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
      if (obj.type !== 'assistant' || obj.isSidechain === true) continue;
      const message = (obj.message ?? {}) as Record<string, unknown>;
      const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId : 'unknown';
      const uuid = typeof obj.uuid === 'string' ? obj.uuid : String(i);
      const evidence = [file + '#L' + (i + 1)];

      const approval = approvalOf(message);
      if (approval) {
        const id = 'claude:' + sessionId + ':' + uuid + ':approval';
        if (!seen.has(id) && !already.has(id)) {
          seen.add(id);
          requests.push({
            id, source: 'claude', summary: 'Claude 请求批准：' + approval,
            class: 'decide', priority: 2, kind: 'decision',
            receivedAt: new Date().toISOString(), evidenceRefs: evidence, provenance: 'agent_output',
            // Session identity for grouping/archive; transcript approvals remain non-replyable (origin is not end-turn/Stop).
            sourceRef: { sessionId, origin: 'transcript-approval' },
          });
        }
        continue;
      }

      if (message.stop_reason !== 'end_turn') continue;
      const text = textOf(message);
      if (!text) continue;
      const question = /[？?]\s*$/.test(text.trim()) || ASK_RE.test(text);
      const id = 'claude:' + sessionId + ':' + uuid;
      if (seen.has(id) || already.has(id)) continue;
      seen.add(id);
      const cwd = typeof obj.cwd === 'string' ? obj.cwd : '';
      const promptId = typeof obj.promptId === 'string' ? obj.promptId : (typeof obj.prompt_id === 'string' ? obj.prompt_id : '');
      requests.push({
        id, source: 'claude', summary: short(text),
        class: question ? 'decide' : 'outcome',
        priority: question ? 2 : 1,
        kind: question ? 'decision' : 'status',
        receivedAt: new Date().toISOString(), evidenceRefs: evidence, provenance: 'agent_output',
        // R16: transcript end_turn items can be replied to too, when the row carries a usable cwd.
        sourceRef: { sessionId, cwd, promptId, origin: 'transcript-end-turn' },
      });
    }

    next[file] = stoppedAt ?? malformedAt ?? effective;
    if (stoppedAt !== undefined) {
      for (const other of files) if (!Object.prototype.hasOwnProperty.call(next, other)) next[other] = -1;
      break;
    }
    if (malformedAt !== undefined) continue;
  }

  return { requests, cursor: next, warnings };
}
