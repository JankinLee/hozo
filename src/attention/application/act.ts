import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type { Ledger } from '../infrastructure/ledger.js';
import type { ActionLevel, PreparedAction } from '../core/types.js';
import { workspaceDir } from '../infrastructure/home.js';

export interface ActPolicy {
  allowed: ActionLevel[];
  workspace: string;
}

export const DEFAULT_ACT_POLICY: ActPolicy = {
  allowed: ['L1'],
  workspace: workspaceDir(),
};

export interface ActResult {
  status: 'executed' | 'denied';
  path?: string;
  reason?: string;
}

export function classifyAction(kind: string): ActionLevel {
  if (kind === 'write_draft') return 'L1';
  if (/^(send|run|call)_/.test(kind)) return 'L2';
  if (/^(delete|publish|pay|external)_/.test(kind)) return 'L3';
  return 'L3';
}

export function isAllowed(level: ActionLevel, policy: ActPolicy): boolean {
  return policy.allowed.includes(level);
}

function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 120) || 'request';
}

export function executeDraft(
  requestId: string,
  prepared: PreparedAction,
  policy: ActPolicy,
  ledger: Ledger,
): ActResult {
  const kind = 'write_draft';
  const level = classifyAction(kind);
  const at = () => new Date().toISOString();

  if (!isAllowed(level, policy)) {
    ledger.append({ kind: 'action', at: at(), requestId, action: { level, kind, status: 'denied', detail: 'level not allowed' } });
    return { status: 'denied', reason: level + ' not allowed' };
  }

  const root = resolve(policy.workspace);
  const filePath = resolve(root, 'outbox', safeId(requestId) + '.md');
  const rel = relative(root, filePath);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    ledger.append({ kind: 'action', at: at(), requestId, action: { level, kind, status: 'denied', detail: 'path escape' } });
    return { status: 'denied', reason: 'path escape' };
  }

  mkdirSync(resolve(root, 'outbox'), { recursive: true });
  writeFileSync(filePath, '# ' + requestId + '\n\n' + prepared.content + '\n', 'utf8');
  ledger.append({ kind: 'action', at: at(), requestId, action: { level, kind, status: 'executed', detail: filePath } });
  return { status: 'executed', path: filePath };
}
