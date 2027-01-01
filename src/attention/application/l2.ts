import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Ledger } from '../infrastructure/ledger.js';
import type { ActionProposal, LedgerEvent, PreparedAction } from '../core/types.js';
import { workspaceDir } from '../infrastructure/home.js';
import { isArchivedUnit } from '../core/archive.js';

export interface L2Result {
  status: 'proposed' | 'executed' | 'denied' | 'invalid';
  token?: string;
  preview?: string;
  path?: string;
  reason?: string;
}

export function proposeL2(
  requestId: string,
  prepared: PreparedAction,
  kind: string,
  payload: Record<string, unknown>,
  ledger: Ledger,
  opts: { ttlMinutes?: number } = {},
): L2Result {
  if (kind !== 'send_message') return { status: 'invalid', reason: 'unsupported L2 action: ' + kind };
  if (isArchivedUnit(ledger.all(), requestId)) return { status: 'denied', reason: 'request is archived' };

  const token = randomBytes(16).toString('hex');
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + (opts.ttlMinutes ?? 10) * 60_000).toISOString();
  const preview = [
    '【L2 动作】' + kind,
    '【请求】' + requestId,
    '【目标】' + String(payload.to ?? '(未指定)'),
    '【内容】' + String(payload.text ?? prepared.content).slice(0, 300),
    '【影响】确认后执行；当前是本地 dry-run 适配器，不会真正外发',
    '【有效期】至 ' + expiresAt,
  ].join('\n');

  const proposal: ActionProposal = { token, requestId, level: 'L2', kind, preview, payload, createdAt, expiresAt };
  ledger.append({ kind: 'action_proposed', at: createdAt, proposal });
  return { status: 'proposed', token, preview };
}

export function confirmL2(
  token: string,
  ledger: Ledger,
  opts: { workspace?: string; now?: Date } = {},
): L2Result {
  const events = ledger.all();
  const proposed = events.find((e): e is Extract<LedgerEvent, { kind: 'action_proposed' }> =>
    e.kind === 'action_proposed' && e.proposal.token === token);
  if (!proposed) return { status: 'invalid', reason: 'unknown token' };

  const p = proposed.proposal;
  if (isArchivedUnit(events, p.requestId)) return { status: 'denied', reason: 'request is archived' };
  if (events.some(e => e.kind === 'action_denied' && e.token === token)) {
    return { status: 'denied', reason: 'already denied' };
  }
  if (events.some(e => e.kind === 'action' && e.action.detail?.includes(token))) {
    return { status: 'denied', reason: 'already used' };
  }
  const now = (opts.now ?? new Date()).getTime();
  if (now > Date.parse(p.expiresAt)) return { status: 'denied', reason: 'expired' };

  const root = resolve(opts.workspace ?? workspaceDir());
  const dir = resolve(root, 'l2-outbox');
  mkdirSync(dir, { recursive: true });
  const path = resolve(dir, token + '.json');
  writeFileSync(path, JSON.stringify({ proposal: p, confirmedAt: new Date().toISOString() }, null, 2), 'utf8');

  ledger.append({
    kind: 'action',
    at: new Date().toISOString(),
    requestId: p.requestId,
    action: { level: 'L2', kind: p.kind, status: 'executed', detail: 'dry-run: ' + path, dryRun: true },
  });
  return { status: 'executed', token, path };
}

export function denyL2(token: string, ledger: Ledger, reason?: string): L2Result {
  const events = ledger.all();
  const proposed = events.find((e): e is Extract<LedgerEvent, { kind: 'action_proposed' }> =>
    e.kind === 'action_proposed' && e.proposal.token === token);
  if (!proposed) return { status: 'invalid', reason: 'unknown token' };
  ledger.append({ kind: 'action_denied', at: new Date().toISOString(), token, reason });
  return { status: 'denied', token };
}
