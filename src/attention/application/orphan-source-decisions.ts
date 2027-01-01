/**
 * G1 common contract: restart reconciliation for DSH / Claude blocking source decisions.
 *
 * The DSH approval/question broker and the Claude PermissionRequest/AskUserQuestion waits live only
 * in daemon memory. After a daemon restart an old request_received record has no live lease: the card
 * has no actionable buttons and — without a terminal resolution — archive would stay blocked forever.
 * This module appends honest terminal records at startup:
 *   - no decision was ever delivered → `returned_to_source` (no verb, no receipt; the native source
 *     flow keeps the request);
 *   - a decision was already `submitted` by a previous process but this process can never observe the
 *     acknowledgement (Claude PermissionRequest hook response delivery / Claude AskUserQuestion
 *     PostToolUse evidence map are in-memory; for DSH after the 30s ack window) → `timeout` with the
 *     `unconfirmedAfterRestart: true` marker (keeps the user's verb, never success, never a receipt);
 *   - DSH `submitted` still inside the 30s window is left untouched so the durable source ack path can
 *     settle it (see resolution-receipts.ts).
 *
 * Codex approval/question/reply have their own recovery (codex-approval/question/reply modules) and
 * are never touched here. This is append-only, idempotent, independent of source-enabled state, and
 * it never answers/approves/resends anything.
 */

import { randomUUID } from 'node:crypto';
import type { AttentionRequest, LedgerEvent, ResolutionRecord } from '../core/types.js';
import type { Ledger } from '../infrastructure/ledger.js';
import { resolutionIdempotencyKey } from '../core/source-action-contract.js';
import { RESOLUTION_ACK_TIMEOUT_MS } from './resolution-receipts.js';

export type OrphanSourceDecisionCapability = 'dsh.approval' | 'dsh.question' | 'claude.permission' | 'claude.question';

/** Source blocking decision capability for a DSH/Claude request; Codex/AgentOS/ordinary requests return undefined. */
export function orphanSourceDecisionCapability(request: AttentionRequest | null | undefined): OrphanSourceDecisionCapability | undefined {
  if (!request) return undefined;
  if (request.source !== 'dsh' && request.source !== 'claude') return undefined;
  const ref = request.sourceRef ?? {};
  if (request.id.startsWith('dsh:approval:')) return 'dsh.approval';
  if (request.id.startsWith('dsh:question:')) return 'dsh.question';
  if (request.id.startsWith('claude-question:')) return 'claude.question';
  if (ref.hookEventName === 'PreToolUse' && ref.toolName === 'AskUserQuestion') return 'claude.question';
  if (request.id.startsWith('claude-hook:') && request.id.includes(':PermissionRequest:')) return 'claude.permission';
  if (ref.hookEventName === 'PermissionRequest') return 'claude.permission';
  return undefined;
}

function restartReturnedRecord(capability: OrphanSourceDecisionCapability, requestId: string, at: string, source: 'dsh' | 'claude'): ResolutionRecord {
  return {
    id: 'res_' + randomUUID(),
    requestId,
    capability,
    status: 'returned_to_source',
    attempt: 1,
    idempotencyKey: resolutionIdempotencyKey(requestId, 'returned_to_source'),
    at,
    settledAt: at,
    error: source === 'dsh'
      ? 'Hozo daemon restarted while this DSH request was pending; no decision was delivered and the request stays with the native DSH flow'
      : 'Hozo daemon restarted while this Claude request was pending; no decision was delivered and the native Claude flow keeps the request',
  };
}

function restartUnconfirmedRecord(current: ResolutionRecord, at: string, source: 'dsh' | 'claude'): ResolutionRecord {
  return {
    ...current,
    status: 'timeout',
    settledAt: at,
    // Keep receipt/verb as historical facts, but add the explicit terminal-for-archive marker.
    // The receipt outcome is never rewritten into a success or a source acknowledgement.
    unconfirmedAfterRestart: true,
    error: source === 'dsh'
      ? 'Hozo daemon restarted before the DSH source acknowledgement arrived; the submitted decision is unconfirmed'
      : 'Hozo daemon restarted before the Claude source acknowledgement/evidence could be observed; the submitted decision is unconfirmed',
  };
}

/**
 * Reconcile DSH approval/question and Claude permission/question records left by a previous daemon
 * process. Returns the number of appended terminal revisions; safe to call repeatedly (append-only,
 * idempotent). Never touches Codex records, succeeded/terminal records, or live in-process entries
 * (none exist at startup).
 */
export function reconcileOrphanSourceDecisions(ledger: Ledger, nowMs: number = Date.now()): number {
  let events: LedgerEvent[];
  try { events = ledger.all(); } catch { return 0; }
  const requests = new Map<string, AttentionRequest>();
  const latestByRequest = new Map<string, ResolutionRecord>();
  for (const event of events) {
    if (event.kind === 'request_received') requests.set(event.request.id, event.request);
    else if (event.kind === 'resolution') latestByRequest.set(event.resolution.requestId, event.resolution);
  }
  const at = new Date(nowMs).toISOString();
  let count = 0;
  for (const [requestId, request] of requests) {
    const capability = orphanSourceDecisionCapability(request);
    if (!capability) continue;
    const source = capability.startsWith('dsh.') ? 'dsh' : 'claude';
    const latest = latestByRequest.get(requestId);
    if (!latest) {
      try {
        ledger.append({ kind: 'resolution', at, resolution: restartReturnedRecord(capability, requestId, at, source) });
        count += 1;
      } catch { /* best-effort; the next startup retries this append */ }
      continue;
    }
    if (latest.capability !== capability || latest.status !== 'submitted') continue;
    if (latest.unconfirmedAfterRestart === true) continue;
    if (source === 'dsh') {
      // The DSH plugin has a durable ack endpoint. Leave a submitted decision inside its 30s window
      // untouched so a post-restart source ack can still settle it to succeeded. Past the window the
      // ack can no longer succeed: mark it terminal-unconfirmed so archive unblocks.
      const submittedMs = Date.parse(latest.at);
      if (Number.isFinite(submittedMs) && nowMs - submittedMs <= RESOLUTION_ACK_TIMEOUT_MS) continue;
    }
    // Claude PermissionRequest delivery (__hozoAfterDelivered) and Claude question PostToolUse
    // evidence live only in the previous daemon process; a new process can never confirm them.
    try {
      ledger.append({ kind: 'resolution', at, resolution: restartUnconfirmedRecord(latest, at, source) });
      count += 1;
    } catch { /* best-effort */ }
  }
  return count;
}
