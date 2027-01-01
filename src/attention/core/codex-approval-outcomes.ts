import type { ResolutionRecord } from './types.js';

/**
 * Codex app-server source decision outcome contract (shared by the adapters, daemon, archive and read model).
 * Approval receipt outcomes name exactly what the source reported for the approved item; question outcomes
 * name only what the source cleared and never prove answer adoption/consumption or delivery. None of these
 * codes proves task delivery, verification or that the human decision was the one the source applied.
 */
export const CODEX_APPROVAL_CAPABILITY = 'codex.approval' as const;
export const CODEX_QUESTION_CAPABILITY = 'codex.question' as const;

/** Capabilities whose source decisions use the Codex terminal resolution contract below. */
export const CODEX_SOURCE_DECISION_CAPABILITIES: readonly string[] = [CODEX_APPROVAL_CAPABILITY, CODEX_QUESTION_CAPABILITY];

export const CODEX_APPROVAL_OUTCOMES = Object.freeze({
  /** Hozo submitted accept and Codex item/completed reported status=completed. */
  APPROVED_ITEM_COMPLETED: 'codex-approved-item-completed',
  /** Hozo submitted decline and Codex item/completed reported status=declined. */
  DECLINED_ITEM_DECLINED: 'codex-declined-item-declined',
  /** Hozo submitted accept but the item reported declined (another client may have answered first). */
  ITEM_DECLINED_AFTER_ACCEPT: 'codex-item-declined-after-accept',
  /** Hozo submitted decline but the item reported completed (another client may have answered first). */
  ITEM_COMPLETED_AFTER_DECLINE: 'codex-item-completed-after-decline',
  /** Codex item/completed reported status=failed. */
  ITEM_FAILED: 'codex-item-failed',
  /** Codex item/completed reported a status other than completed/declined/failed (or none). */
  ITEM_STATUS_OTHER: 'codex-item-status-other',
  /** No item outcome was observed before turn end, connection loss, source disable or the outcome TTL. */
  OUTCOME_UNCONFIRMED: 'codex-outcome-unconfirmed',
  /** The source request was cleared before Hozo submitted a decision (possibly another client answered first). */
  REQUEST_CLEARED: 'codex-request-cleared',
  /** A Hozo decision was selected but not written because the source request was already resolved. */
  DECISION_NOT_SUBMITTED: 'codex-decision-not-submitted',
  /** Connection lost / source disabled / daemon stopped before a decision could be written. */
  CONNECTION_LOST: 'codex-connection-lost',
} as const);

export type CodexApprovalOutcome = (typeof CODEX_APPROVAL_OUTCOMES)[keyof typeof CODEX_APPROVAL_OUTCOMES];

export const CODEX_QUESTION_OUTCOMES = Object.freeze({
  /**
   * Hozo wrote answers to the app-server connection and later observed serverRequest/resolved (or the
   * turn ended, the connection closed, the outcome window elapsed or the daemon restarted). Codex emits
   * no item/completed for item/tool/requestUserInput, so this only records that the source cleared the
   * pending request after the answer was submitted; adoption/consumption of the answers is unconfirmed.
   */
  ANSWER_SUBMITTED_UNCONFIRMED: 'codex-answer-unconfirmed',
  /** The source request was cleared before Hozo submitted any answer (another client may have answered first). */
  QUESTION_CLEARED: 'codex-question-cleared',
  /** An answer batch was selected but not written because the source request was already resolved/closed. */
  ANSWER_NOT_SUBMITTED: 'codex-answer-not-submitted',
  /** Connection lost / source disabled / daemon stopped before answers could be written. */
  CONNECTION_LOST: 'codex-connection-lost',
} as const);

export type CodexQuestionOutcome = (typeof CODEX_QUESTION_OUTCOMES)[keyof typeof CODEX_QUESTION_OUTCOMES];

const TERMINAL_CODEX_OUTCOMES = new Set<string>([
  ...Object.values(CODEX_APPROVAL_OUTCOMES),
  ...Object.values(CODEX_QUESTION_OUTCOMES),
]);

/**
 * True when a resolution is a terminal Codex source decision record (a source item outcome, a source-cleared
 * request, an explicit non-submission or an unconfirmed record). Such an item is no longer an open
 * Hozo obligation; 'submitted' records have no such receipt and stay pending.
 */
export function isCodexTerminalResolution(resolution: ResolutionRecord | null | undefined): boolean {
  if (!resolution || !CODEX_SOURCE_DECISION_CAPABILITIES.includes(resolution.capability)) return false;
  const receipt = resolution.receipt;
  if (!receipt || receipt.source !== 'codex' || typeof receipt.outcome !== 'string') return false;
  return TERMINAL_CODEX_OUTCOMES.has(receipt.outcome);
}
