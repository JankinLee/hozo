// AgentOS (harness-os) decision writeback: NOT SUPPORTED — fail closed + read-only handoff.
//
// harness-os HEAD has no public decision endpoint, A2A server, webhook or decision CLI; the only
// real decision path is the AgentOS owner clicking the original Feishu card. See
// attention/workspace/proposals/n2-agentos-external-writeback.md for the read-only research.
// Hozo therefore:
//   - never offers resume/terminate buttons for AgentOS requests;
//   - never POSTs a decision, and has no env-configurable writeback channel;
//   - keeps interrupted dispatches visible read-only with a truthful handoff note.
// The old E1 loopback channel (/api/attention/decisions + HOZO_AGENTOS_ATTENTION_*) is dead
// (the AgentOS-side change was reverted) and must never be revived by env configuration.

import type { AttentionRequest, LedgerEvent, ResolutionRecord } from '../core/types.js';

export const AGENTOS_DECISION_CAPABILITY = 'agentos.decision' as const;

/** Truthful reason shown in status/read-model and on cards: there is no public writeback interface. */
export const AGENTOS_DECISION_UNSUPPORTED_REASON =
  'AgentOS（harness-os）当前没有公开的决策回写接口（无 A2A / HTTP decision API），Hozo 无法代你提交恢复或终止决定';
/** What the user can do instead: handle the dispatch in AgentOS itself. Hozo only reads the inbox. */
export const AGENTOS_DECISION_HANDOFF =
  '请在 AgentOS 的原飞书卡片 / 话题中自行处理该中断派发（继续或终止）；Hozo 只读展示，不会向 AgentOS 写入任何决定';

export interface AgentOsSourceRef {
  dispatchId: string;
  status: string;
}

/** Only an agentos request with a non-empty sanitized dispatchId + status is a handoff candidate. */
export function agentosSourceRef(request: AttentionRequest | undefined | null): AgentOsSourceRef | null {
  if (!request || request.source !== 'agentos') return null;
  const ref = request.sourceRef;
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null;
  const dispatchId = (ref as Record<string, unknown>).dispatchId;
  const status = (ref as Record<string, unknown>).status;
  if (typeof dispatchId !== 'string' || dispatchId.trim().length === 0) return null;
  if (typeof status !== 'string' || status.trim().length === 0) return null;
  return { dispatchId, status };
}

/** The latest ledger resolution for one request (the ledger is append-only; last record wins). */
export function latestAgentOsResolution(events: LedgerEvent[], requestId: string): ResolutionRecord | undefined {
  let latest: ResolutionRecord | undefined;
  for (const e of events) {
    if (e.kind === 'resolution' && e.resolution.requestId === requestId) latest = e.resolution;
  }
  return latest;
}

export interface AgentOsInterruptedRequest {
  id: string;
  dispatchId: string;
}

/**
 * Read-only: AgentOS requests whose latest observed row is still an interrupted dispatch.
 * sourceRef.status must be 'interrupted' (AgentOS collaboration-inbox statuses are
 * pending|interrupted|resuming), the request must be the most recent observed status for that
 * dispatchId, and its latest ledger resolution must not already be a succeeded writeback from
 * the retired E1 channel. These requests get a handoff note, never a pending action.
 */
export function agentosInterruptedRequests(events: LedgerEvent[]): AgentOsInterruptedRequest[] {
  const requests = new Map<string, AttentionRequest>();
  const latestRequestByDispatch = new Map<string, string>();
  for (const e of events) {
    if (e.kind !== 'request_received') continue;
    const ref = agentosSourceRef(e.request);
    if (!ref) continue;
    requests.set(e.request.id, e.request);
    latestRequestByDispatch.set(ref.dispatchId, e.request.id);
  }
  const out: AgentOsInterruptedRequest[] = [];
  for (const [id, request] of requests) {
    const ref = agentosSourceRef(request);
    if (!ref || ref.status.trim().toLowerCase() !== 'interrupted') continue;
    if (latestRequestByDispatch.get(ref.dispatchId) !== id) continue;
    if (latestAgentOsResolution(events, id)?.status === 'succeeded') continue;
    out.push({ id, dispatchId: ref.dispatchId });
  }
  return out;
}
