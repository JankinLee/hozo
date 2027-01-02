import type { Ledger } from '../infrastructure/ledger.js';
import type { LedgerEvent, ResolutionRecord } from '../core/types.js';
import { BRIDGE_CHOICE_CAPABILITY } from './bridge-choice.js';
import {
  CODEX_APPROVAL_OUTCOMES,
  CODEX_QUESTION_CAPABILITY,
  CODEX_QUESTION_OUTCOMES,
  CODEX_SOURCE_DECISION_CAPABILITIES,
  isCodexTerminalResolution,
} from '../core/codex-approval-outcomes.js';

/**
 * Generic timeout revision. A submitted Codex approval/question has no durable ack path after a
 * restart: its timeout must still carry the terminal Codex receipt so it closes the card and unblocks
 * archive instead of lingering as awaiting_source_ack forever (never success).
 */
function timeoutResolution(current: ResolutionRecord, settledAt: string, error?: string): ResolutionRecord {
  const baseError = error ?? current.error ?? 'source acknowledgement timeout';
  if (CODEX_SOURCE_DECISION_CAPABILITIES.includes(current.capability) && !isCodexTerminalResolution(current)) {
    const question = current.capability === CODEX_QUESTION_CAPABILITY;
    return {
      ...current,
      status: 'timeout',
      settledAt,
      receipt: {
        at: settledAt,
        source: 'codex',
        outcome: question ? CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED : CODEX_APPROVAL_OUTCOMES.OUTCOME_UNCONFIRMED,
        detail: question
          ? 'The Codex serverRequest/resolved outcome was not observed before the acknowledgement window ended; the answers were submitted but adoption is unconfirmed, not successful.'
          : 'The Codex item/completed outcome was not observed before the acknowledgement window ended; outcome unconfirmed, not approved or successful.',
      },
      error: baseError,
    };
  }
  return { ...current, status: 'timeout', settledAt, error: baseError };
}

/** Same window as the live DSH approval/question acknowledgement timers. */
export const RESOLUTION_ACK_TIMEOUT_MS = 30_000;

/** How long an in-memory Claude question answer mapping may be matched by PostToolUse before it is pruned and the resolution may time out. */
export const CLAUDE_QUESTION_ANSWER_TTL_MS = 5 * 60_000;

export interface ResolutionAckResult { ok: boolean; error?: string; idempotent?: boolean }

function latestById(events: LedgerEvent[]): Map<string, ResolutionRecord> {
  const latest = new Map<string, ResolutionRecord>();
  for (const event of events) if (event.kind === 'resolution') latest.set(event.resolution.id, event.resolution);
  return latest;
}

/**
 * Settle a submitted source resolution from a source acknowledgement. The live daemon keeps
 * in-memory timers/outcomes while running; after a restart those are gone, so the ledger is the
 * durable source of truth. Only a matching outcome and capability can turn submitted → succeeded.
 * Success is idempotent for the same outcome. A late ack past the live timeout window is rejected
 * and the timeout is persisted so the record never stays submitted forever.
 */
export function settleSubmittedResolutionFromAck(
  ledger: Ledger,
  args: { resolutionId?: unknown; outcome?: unknown; capabilities?: string[]; nowMs?: number; feedbackInjected?: unknown },
): ResolutionAckResult {
  const id = typeof args.resolutionId === 'string' ? args.resolutionId : '';
  const outcome = typeof args.outcome === 'string' ? args.outcome : '';
  if (!id || !outcome) return { ok: false, error: 'resolutionId and outcome required' };
  const current = latestById(ledger.all()).get(id);
  if (!current) return { ok: false, error: 'unknown or already settled resolution' };
  if (args.capabilities && !args.capabilities.includes(current.capability)) return { ok: false, error: 'unknown or already settled resolution' };
  if (!current.receipt || current.receipt.outcome !== outcome) return { ok: false, error: 'outcome required and must match' };
  // An M10 source-return teaches the source something only when the host injected the feedback.
  // The ack must carry that receipt even on the durable post-restart path; without it the record may not close.
  if (current.m10Feedback && current.m10Feedback.state !== 'delivered' && args.feedbackInjected !== true) {
    return { ok: false, error: 'M10 feedback injection receipt required' };
  }
  if (current.status === 'succeeded') {
    if (current.m10Feedback && current.m10Feedback.state !== 'delivered') {
      // Repair a previously closed record that still has pending feedback (append-only revision).
      const settledAt = new Date(args.nowMs ?? Date.now()).toISOString();
      ledger.append({ kind: 'resolution', at: settledAt, resolution: { ...current, m10Feedback: { ...current.m10Feedback, state: 'delivered', at: settledAt, sourceAck: true } } });
      return { ok: true };
    }
    return { ok: true, idempotent: true };
  }
  if (current.status !== 'submitted') return { ok: false, error: 'unknown or already settled resolution' };
  const nowMs = args.nowMs ?? Date.now();
  const submittedMs = Date.parse(current.at);
  if (Number.isFinite(submittedMs) && nowMs - submittedMs > RESOLUTION_ACK_TIMEOUT_MS) {
    const settledAt = new Date(nowMs).toISOString();
    ledger.append({ kind: 'resolution', at: settledAt, resolution: timeoutResolution(current, settledAt) });
    return { ok: false, error: 'source acknowledgement timeout' };
  }
  const settledAt = new Date(nowMs).toISOString();
  const succeeded: ResolutionRecord = { ...current, status: 'succeeded', settledAt, receipt: { ...current.receipt, at: settledAt }, ...(current.m10Feedback ? { m10Feedback: { ...current.m10Feedback, state: 'delivered' as const, at: settledAt, sourceAck: true } } : {}) };
  ledger.append({ kind: 'resolution', at: settledAt, resolution: succeeded });
  return { ok: true };
}

/**
 * Persist timeout for submitted resolutions whose source acknowledgement never arrived.
 * `skipIds` preserves resolutions owned by live in-process ack timers. Ledger order is the latest-
 * wins truth: once a resolution is timeout/succeeded/failed it is never swept again.
 */
export function sweepSubmittedResolutions(
  ledger: Ledger,
  nowMs: number = Date.now(),
  opts: { timeoutMs?: number; skipIds?: Iterable<string> } = {},
): number {
  const timeoutMs = opts.timeoutMs ?? RESOLUTION_ACK_TIMEOUT_MS;
  const skip = new Set(opts.skipIds ?? []);
  const latest = latestById(ledger.all());
  const settledAt = new Date(nowMs).toISOString();
  let count = 0;
  for (const [id, current] of latest) {
    if (current.status !== 'submitted' || skip.has(id)) continue;
    // Source Bridge choices are a local file outbox, not a native source write awaiting an ack.
    // They have no source receipt; keep the explicit "submitted/unconfirmed" state instead of
    // manufacturing a timeout that would imply an acknowledgement was expected and lost.
    if (current.capability === BRIDGE_CHOICE_CAPABILITY) continue;
    const at = Date.parse(current.at);
    if (!Number.isFinite(at) || nowMs - at <= timeoutMs) continue;
    ledger.append({ kind: 'resolution', at: settledAt, resolution: timeoutResolution(current, settledAt) });
    count++;
  }
  return count;
}
