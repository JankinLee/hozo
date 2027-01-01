/**
 * G1 source capability manifest — the single source of truth for what each built-in source can do.
 *
 * Read-only presentation data and pure query helpers only. Nothing here authorizes, routes, gates,
 * judges, prepares, replies or executes: router / decision-sufficiency / capability-grants / judge /
 * prepare / daemon action paths must never import or consume it (guarded by architecture.spec.ts).
 *
 * `evidence` on a cell is the STATIC evidence/receipt TYPE the capability can produce when it is
 * available. It is not a claim that evidence or a receipt currently exists; needs_setup/disabled
 * cells still carry their specification type. Actual receipts come only from recorded source
 * resolutions/acks (never from this manifest or the runtime view).
 */

export const SOURCE_CAPABILITY_NAMES = ['observe', 'approval', 'question', 'reply', 'receipt'] as const;
export type SourceCapabilityName = (typeof SOURCE_CAPABILITY_NAMES)[number];

export const SOURCE_CAPABILITY_SOURCES = ['claude', 'codex', 'dsh'] as const;
export type SourceCapabilitySource = (typeof SOURCE_CAPABILITY_SOURCES)[number];

export const SOURCE_CAPABILITY_SUPPORTS = ['supported', 'partial', 'unsupported'] as const;
export type SourceCapabilitySupport = (typeof SOURCE_CAPABILITY_SUPPORTS)[number];

export const SOURCE_CAPABILITY_EVIDENCE_LEVELS = [
  'source-event',
  'source-ack',
  'source-ack-or-turn-end',
  'turn-end',
  'validated-run',
  'hook-response',
  'tool-executed',
  'item-outcome',
  'request-resolved',
  'turn-outcome',
  'none',
] as const;
export type SourceCapabilityEvidenceLevel = (typeof SOURCE_CAPABILITY_EVIDENCE_LEVELS)[number];

export const SOURCE_REQUIREMENT_CODES = [
  'source-enabled',
  'claude-transcript-or-hooks',
  'claude-hooks',
  'claude-question-hooks',
  'claude-cli',
  'codex-transcript',
  'codex-app-server-control-socket',
  'codex-app-server-attached',
  'dsh-plugin-installed',
  'dsh-plugin-registered',
  'dsh-approvals-opt-in',
  'dsh-questions-opt-in',
  'dsh-replies-opt-in',
  'dsh-receipt-channel-opt-in',
] as const;
export type SourceRequirementCode = (typeof SOURCE_REQUIREMENT_CODES)[number];

export const SOURCE_LIMIT_CODES = [
  'transcript-readonly-polling',
  'claude-permission-request-only',
  'claude-permission-native-fallback',
  'claude-permission-no-source-ack',
  'claude-question-host-permission-mode',
  'claude-question-no-subagents',
  'claude-question-native-fallback',
  'claude-question-tool-executed-only',
  'claude-reply-stop-only',
  'claude-reply-session-validated',
  'claude-receipt-validated-run-only',
  'codex-turn-end-events-only',
  'codex-approval-command-file-change-only',
  'codex-approval-attach-only',
  'codex-approval-first-responder-wins',
  'codex-approval-resolved-not-success',
  'codex-approval-item-outcome-not-delivery',
  'codex-experimental-api-declared',
  'codex-question-mode-unsupported',
  'codex-question-attach-only',
  'codex-question-first-responder-wins',
  'codex-question-secret-not-claimed',
  'codex-question-single-answer',
  'codex-question-no-adoption-proof',
  'codex-reply-transcript-turn-end-only',
  'codex-reply-existing-thread-only',
  'codex-reply-explicit-user-action',
  'codex-reply-idle-check-not-atomic',
  'codex-reply-no-auto-retry',
  'codex-reply-text-immutable',
  'codex-reply-unconfirmed-on-uncertainty',
  'codex-reply-turn-outcome-not-delivery',
  'native-source-ui-kept',
  'no-source-writeback',
  'no-source-receipt',
  'dsh-plugin-events-only',
  'dsh-native-fallback-on-timeout',
  'dsh-plan-review-native',
  'dsh-question-blocking-only',
  'dsh-unavailable-fallback-unverified',
  'dsh-accepted-not-complete',
  'dsh-reply-turn-end-correlated',
  'ack-not-delivery',
  'turn-or-run-ended-not-delivery',
] as const;
export type SourceLimitCode = (typeof SOURCE_LIMIT_CODES)[number];

export interface SourceCapabilityRequirementSpec {
  readonly code: SourceRequirementCode;
  readonly note: string;
}

export interface SourceCapabilityLimitSpec {
  readonly code: SourceLimitCode;
  readonly note: string;
}

export interface SourceCapabilityEvidenceSpec {
  readonly level: SourceCapabilityEvidenceLevel;
  /** Explains the static evidence type; must not be read as proof that a receipt currently exists. */
  readonly note: string;
}

export interface SourceCapabilitySpecEntry {
  readonly capability: SourceCapabilityName;
  readonly support: SourceCapabilitySupport;
  readonly requirements: readonly SourceCapabilityRequirementSpec[];
  /** Static evidence/receipt type for this capability when available; not a current receipt. */
  readonly evidence: SourceCapabilityEvidenceSpec;
  readonly limits: readonly SourceCapabilityLimitSpec[];
}

export interface SourceCapabilityManifestEntry {
  readonly source: SourceCapabilitySource;
  readonly label: string;
  readonly capabilities: readonly SourceCapabilitySpecEntry[];
}

const REQUIREMENT_NOTES: Record<SourceRequirementCode, string> = {
  'source-enabled': 'The source must be enabled (read-only consent) in Sources.',
  'claude-transcript-or-hooks': 'Claude observation needs the configured transcript path to exist or at least one supported Hozo Claude Code http hook event (Stop, SubagentStop, Notification, PermissionRequest, StopFailure, Interrupt) installed.',
  'claude-hooks': 'Requires an installed Hozo Claude Code http hook for the PermissionRequest event in the Claude settings; other hook events or non-http handlers do not count.',
  'claude-question-hooks': 'Requires installed Hozo Claude Code http hooks for BOTH PreToolUse and PostToolUse in entries whose matcher is exactly AskUserQuestion; one event alone, an empty/other matcher or non-http handlers do not count.',
  'claude-cli': 'Requires the Claude Code CLI executable to exist on this machine and report a version at least 2.1.259 (the runner minimum); its path is never exposed by the API/UI.',
  'codex-transcript': 'At least one configured Codex session transcript path must exist.',
  'codex-app-server-control-socket': 'A running Codex shared app-server control socket must exist under CODEX_HOME (detected read-only through the control directory entry). Hozo only attaches to it and never starts, stops or restarts the Codex daemon, updater or plugins; socket presence alone is not attachment.',
  'codex-app-server-attached': 'Hozo must currently be attached to the running Codex shared app-server (initialize completed with experimentalApi declared, thread/loaded/list and thread/resume subscription). A socket presence or a transcript path never satisfies this requirement; when the daemon reports no live attachment the Codex approval/question/reply cells stay needs_setup.',
  'dsh-plugin-installed': 'Requires the Hozo DSH host plugin installed under the DSH plugins directory.',
  'dsh-plugin-registered': 'Requires the Hozo DSH host plugin registered in at least one DSH profile.',
  'dsh-approvals-opt-in': 'Requires approvals: true explicitly in the DSH plugin settings; a fresh install defaults to false and installation never enables it.',
  'dsh-questions-opt-in': 'Requires questions: true explicitly in the DSH plugin settings; a fresh install defaults to false and installation never enables it.',
  'dsh-replies-opt-in': 'Requires replies: true explicitly in the DSH plugin settings; a fresh install defaults to false and installation never enables it.',
  'dsh-receipt-channel-opt-in': 'Requires at least one of approvals / questions / replies to be explicitly true in the DSH plugin settings; this is an OR, not three separate requirements — any one enabled channel yields source ack or turn-end evidence.',
};

const EVIDENCE_NOTES: Record<SourceCapabilityEvidenceLevel, string> = {
  'source-event': 'Static evidence type when available: observed source event (transcript, hook or plugin event); no action receipt. Not a claim that an event or receipt has already been received.',
  'source-ack': 'Static receipt type when available: explicit acknowledgement from the source plugin that it accepted the answer. Not proof that a receipt currently exists.',
  'source-ack-or-turn-end': 'Static receipt type when available: a source plugin ack for an enabled approvals/questions channel OR a correlated turn-end for an enabled replies channel. Which one occurs depends on the enabled DSH channel; neither proves the work was delivered or verified, and this is not a claim that a receipt currently exists.',
  'turn-end': 'Static receipt type when available: completion correlated with a matching source turn-end event. Not a claim that a turn-end receipt currently exists.',
  'validated-run': 'Static receipt type when available: validated CLI run (matching session plus successful result/exit); proves the run ended, not work delivery. Not a claim that a receipt currently exists.',
  'hook-response': 'Static evidence type when approval is available: decision written back as the blocking hook HTTP response; there is no independent source acknowledgement. Not a claim that a decision was already written.',
  'tool-executed': 'Static evidence type when Claude question hooks are available: a matching PostToolUse for the same session and tool_use_id whose tool_response.answers equals the answers Hozo returned. It proves only that the source tool executed with those answers; it is not an explicit approval acknowledgement, model adoption of the answers, or proof the task was completed or delivered. Not a claim that a receipt currently exists.',
  'item-outcome': 'Static evidence type when Codex command/file-change approvals are available: item/completed for the same thread/turn/item with a status (completed or declined after the matching Hozo decision; failed/other/contradicting statuses stay non-success). It records only what the source reported for that item, not task completion, delivery or verification. serverRequest/resolved alone is never this evidence: it may have been answered by another client first. Not a claim that a receipt currently exists.',
  'request-resolved': 'Static evidence type when Codex structured questions are available: only the source serverRequest/resolved notification clearing the pending request. Codex emits no item/completed for item/tool/requestUserInput, and resolved does not prove the answers were adopted or consumed, the model used them, or the work was delivered or verified. Not a claim that a receipt currently exists.',
  'turn-outcome': 'Static receipt type when Codex replies are available: the real turn/completed status for the same threadId and turnId as the turn that turn/start returned. It proves only that the new turn ended (completed/failed/interrupted); it does not prove the reply was adopted, the task was delivered, or the work was verified. Not a claim that a turn-outcome receipt currently exists.',
  none: 'No source evidence or receipt type exists for this capability (static specification only).',
};

const LIMIT_NOTES: Record<SourceLimitCode, string> = {
  'transcript-readonly-polling': 'Transcript ingestion is read-only polling; Hozo never writes to the source transcript.',
  'claude-permission-request-only': 'Only Claude PermissionRequest hooks are answered; other approval kinds are not claimed.',
  'claude-permission-native-fallback': 'On timeout or with no Hozo decision no hook decision is returned and Claude keeps its native permission UI.',
  'claude-permission-no-source-ack': 'PermissionRequest has no independent source acknowledgement; a written hook response does not prove the work continued or was delivered.',
  'claude-question-host-permission-mode': 'AskUserQuestion is available in the interactive Claude TUI; non-interactive -p runs expose it only with a permission host (for example --permission-prompt-tool), and --permission-prompts none removes it. Hozo does not change Claude launch arguments.',
  'claude-question-no-subagents': 'AskUserQuestion is not available inside Claude subagents.',
  'claude-question-native-fallback': 'On timeout, cancellation, client abort or invalid/incomplete input Hozo returns no hook decision ({}) so Claude keeps its native permission/question flow; Hozo never returns allow without complete answers.',
  'claude-question-tool-executed-only': 'A matching PostToolUse proves only that the source tool executed with the answers Hozo returned; it is not an explicit approval acknowledgement, model adoption of the answers, or proof the task was completed or delivered.',
  'claude-reply-stop-only': 'Only main-agent Stop-family cards (Stop hook or transcript end_turn with a usable session and cwd) are replyable.',
  'claude-reply-session-validated': 'The reply runner validates init/result session_id, result success and exit code; timeouts or missing results stay unconfirmed and are never auto-retried.',
  'claude-receipt-validated-run-only': 'Only the Claude reply path yields a validated CLI result receipt; approval has no independent source receipt.',
  'codex-turn-end-events-only': 'Codex observation ingests only task_complete / turn_aborted transcript events.',
  'codex-approval-command-file-change-only': 'Within the approval capability only item/commandExecution/requestApproval and item/fileChange/requestApproval are claimed; item/permissions/requestApproval, mcpServer/elicitation/request and every other server request keep their native Codex handling (item/tool/requestUserInput is claimed only by the separate question capability). Hozo never auto-approves, auto-declines, auto-answers or times out a pending decision; it writes only accept or decline after an explicit user allow-once/reject.',
  'codex-approval-attach-only': 'Attach-only: Hozo attaches to an already running Codex shared app-server control socket through the local WebSocket transport and never starts, stops or restarts the Codex daemon, updater or plugins. Without a running control socket the read-only transcript polling remains and approvals stay in the native Codex UI.',
  'codex-approval-first-responder-wins': 'The same server request is broadcast to every subscribed client and the first response wins. The Codex native UI or another client may answer first; a late Hozo response is ignored and never recorded as a submitted decision.',
  'codex-approval-resolved-not-success': 'serverRequest/resolved only clears the pending request (it can be caused by another client answering first or by turn lifecycle cleanup). It never completes an approval or proves success; only the matching item/completed status is used as the item outcome.',
  'codex-approval-item-outcome-not-delivery': 'A matching item/completed (completed after Hozo accept, declined after Hozo reject) records only what the source reported for that item; it does not prove task completion, delivery or verification. Contradicting statuses, failed/other statuses, a turn ending without the item outcome, connection loss and the explicit outcome TTL are recorded as non-success or unconfirmed.',
  'codex-experimental-api-declared': 'Hozo attaches with capabilities.experimentalApi:true so the Codex host may deliver experimental server requests such as item/tool/requestUserInput; experimental methods may change or be mode-gated. Unknown experimental server requests stay deferred to the native/other clients and are never auto-answered.',
  'codex-question-mode-unsupported': 'item/tool/requestUserInput is triggered only by the source session: Plan mode (the turn starter declares experimentalApi:true and sends collaborationMode plan) or Default mode with the Codex feature default_mode_request_user_input enabled. Hozo cannot statically confirm the current Codex session mode/feature and never changes Codex config, feature flags, mode or turns.',
  'codex-question-attach-only': 'Attach-only: Hozo attaches to an already running Codex shared app-server control socket and never starts, stops or restarts the Codex daemon, updater or plugins. Without a live Hozo attachment (socket presence alone is not attachment) the question cell stays needs_setup and questions remain in the native Codex UI.',
  'codex-question-first-responder-wins': 'The same server request is broadcast to subscribed clients that declared experimentalApi; the first response wins. The Codex native UI or another client may answer first; a source-cleared request clears Hozo\'s card without a Hozo submitted answer, and a late Hozo answer is never recorded as submitted.',
  'codex-question-secret-not-claimed': 'Questions with isSecret:true (any secret question in the batch) are not claimed, displayed or answered by Hozo; they remain with the native Codex UI/other clients. Real codex-cli 0.179.0 currently forces isSecret:false for this host request, but Hozo fails closed if it ever becomes true.',
  'codex-question-single-answer': 'Each Codex question accepts exactly one answer: one offered option label, or custom text only when the source sets isOther:true (custom is hidden and rejected when isOther:false). Codex questions have no multiSelect.',
  'codex-question-no-adoption-proof': 'Codex emits no item/completed for item/tool/requestUserInput. Hozo writes at most {answers:{questionId:{answers:[value]}}} to the same JSON-RPC id and records only submitted; serverRequest/resolved (or turn end, connection loss, the outcome TTL or a daemon restart) settles it to an unconfirmed/returned terminal record. Resolved only clears the pending request; it does not prove the host consumed or adopted the answers, the model used them, or the work was delivered.',
  'codex-reply-transcript-turn-end-only': 'Only real Codex transcript turn-end cards (task_complete / turn_aborted) are reply targets. Approval cards, structured-question cards and arbitrary hand-authored items are never reply targets, and Hozo adds no reply button to them.',
  'codex-reply-existing-thread-only': 'Hozo replies only on an existing thread mapped from the transcript (rollout session_meta thread id, or a unique live thread id+sessionId mapping). It never calls thread/start, never creates a new Codex session and only calls thread/resume to load/subscribe the already existing thread.',
  'codex-reply-explicit-user-action': 'A Codex reply is sent only after an explicit user action (form submit / authenticated API call). There is no auto-reply, auto-approval or automatic continuation of a turn.',
  'codex-reply-idle-check-not-atomic': 'Before turn/start Hozo requires thread/read status idle (resuming a not-loaded thread first and re-reading). Codex 0.179.0 has no start-only-if-idle parameter and a turn/start on an active thread merges input into the active turn instead of rejecting; Hozo never steers or queues, and a returned turn id already observed before the request is recorded as unconfirmed. A concurrent start between the final idle read and turn/start cannot be made atomic.',
  'codex-reply-no-auto-retry': 'Failures proven to happen before any turn started (not attached, source disabled, active thread, mapping/read failure, explicit RPC rejection of turn/start) are recorded failed and can be retried only by an explicit user action reusing the same replyId and text. Timeouts, connection loss, invalid responses and merged input are unconfirmed and are never retried automatically or through the same replyId.',
  'codex-reply-text-immutable': 'Reply text is immutable per replyId and is sent as one text input of a single new turn; Hozo never edits, re-sends or reuses the replyId for different text.',
  'codex-reply-unconfirmed-on-uncertainty': 'Every uncertain outcome (turn/start timeout, connection loss, daemon shutdown, source disabled mid-flight, missing turn/completed past the timeout, unknown turn status, or a restart that loses the mapping) is recorded unconfirmed and is never upgraded to success. On daemon start, leftover submitting/running Codex replies become unconfirmed.',
  'codex-reply-turn-outcome-not-delivery': 'A succeeded Codex reply means only that the correlated new turn reported turn/completed with status completed. It is not verified task delivery, not model adoption of the reply, and not a source receipt; failed/interrupted turns are recorded as failed, never success.',
  'native-source-ui-kept': 'The native source UI stays responsible for approvals/questions; Hozo renders no clickable action buttons for them.',
  'no-source-writeback': 'Hozo has no writeback channel to this source; replies are impossible and never faked.',
  'no-source-receipt': 'No source receipt exists for this capability and Hozo never fabricates one.',
  'dsh-plugin-events-only': 'DSH observation comes only from events forwarded by the installed and registered host plugin.',
  'dsh-native-fallback-on-timeout': 'When no decision is reached before the lease deadline (or Hozo returns it), the native source flow handles it; Hozo answers handled:false and records returned_to_source, never an invented decision.',
  'dsh-plan-review-native': 'DSH questions with approval / plan-review intent keep their native presentation and are not claimed.',
  'dsh-question-blocking-only': 'Only blocking DSH ask() user-questions (no wait) are claimed when questions opt-in is true; timed asks carrying wait keep DSH native foreground UI.',
  'dsh-unavailable-fallback-unverified': 'When Hozo answers handled:true with outcome unavailable (judge/ingest did not settle or the handler failed after claiming), whether the installed DSH host then falls back to its native approval UI has not been verified on a real host. Hozo never fabricates a decision or receipt; verify this path on your DSH version.',
  'dsh-accepted-not-complete': 'DSH reply accepted only means DSH admitted the prompt; it is not completion.',
  'dsh-reply-turn-end-correlated': 'A DSH reply counts as completed only after a turn-end correlated with the reply (completed reason); other reasons fail the reply.',
  'ack-not-delivery': 'A plugin ack proves the source plugin accepted the answer; it does not prove the work was delivered or verified.',
  'turn-or-run-ended-not-delivery': 'DSH turn-end/completed or Claude run-ended/succeeded only proves the source finished processing the turn/run; it is not proof the work was delivered or verified.',
};

function capability(
  name: SourceCapabilityName,
  support: SourceCapabilitySupport,
  requirements: readonly SourceRequirementCode[],
  evidence: SourceCapabilityEvidenceLevel,
  limits: readonly SourceLimitCode[],
): SourceCapabilitySpecEntry {
  return {
    capability: name,
    support,
    requirements: requirements.map(code => ({ code, note: REQUIREMENT_NOTES[code] })),
    evidence: { level: evidence, note: EVIDENCE_NOTES[evidence] },
    limits: limits.map(code => ({ code, note: LIMIT_NOTES[code] })),
  };
}

const DSH_REQUIREMENTS: readonly SourceRequirementCode[] = ['source-enabled', 'dsh-plugin-installed', 'dsh-plugin-registered'];
const DSH_APPROVAL_REQUIREMENTS: readonly SourceRequirementCode[] = [...DSH_REQUIREMENTS, 'dsh-approvals-opt-in'];
const DSH_QUESTION_REQUIREMENTS: readonly SourceRequirementCode[] = [...DSH_REQUIREMENTS, 'dsh-questions-opt-in'];
const DSH_REPLY_REQUIREMENTS: readonly SourceRequirementCode[] = [...DSH_REQUIREMENTS, 'dsh-replies-opt-in'];
const DSH_RECEIPT_REQUIREMENTS: readonly SourceRequirementCode[] = [...DSH_REQUIREMENTS, 'dsh-receipt-channel-opt-in'];
const CLAUDE_REPLY_REQUIREMENTS: readonly SourceRequirementCode[] = ['source-enabled', 'claude-transcript-or-hooks', 'claude-cli'];

const RAW_MANIFEST: SourceCapabilityManifestEntry[] = [
  {
    source: 'claude',
    label: 'Claude Code',
    capabilities: [
      capability('observe', 'supported', ['source-enabled', 'claude-transcript-or-hooks'], 'source-event', ['transcript-readonly-polling']),
      capability('approval', 'supported', ['source-enabled', 'claude-hooks'], 'hook-response', ['claude-permission-request-only', 'claude-permission-native-fallback', 'claude-permission-no-source-ack']),
      capability('question', 'supported', ['source-enabled', 'claude-question-hooks'], 'tool-executed', ['claude-question-host-permission-mode', 'claude-question-no-subagents', 'claude-question-native-fallback', 'claude-question-tool-executed-only']),
      capability('reply', 'supported', CLAUDE_REPLY_REQUIREMENTS, 'validated-run', ['claude-reply-stop-only', 'claude-reply-session-validated', 'turn-or-run-ended-not-delivery']),
      capability('receipt', 'partial', CLAUDE_REPLY_REQUIREMENTS, 'validated-run', ['claude-receipt-validated-run-only', 'claude-permission-no-source-ack', 'turn-or-run-ended-not-delivery']),
    ],
  },
  {
    source: 'codex',
    label: 'Codex',
    capabilities: [
      capability('observe', 'supported', ['source-enabled', 'codex-transcript'], 'source-event', ['transcript-readonly-polling', 'codex-turn-end-events-only']),
      capability('approval', 'partial', ['source-enabled', 'codex-app-server-control-socket', 'codex-app-server-attached'], 'item-outcome', ['codex-experimental-api-declared', 'codex-approval-command-file-change-only', 'codex-approval-attach-only', 'codex-approval-first-responder-wins', 'codex-approval-resolved-not-success', 'codex-approval-item-outcome-not-delivery']),
      capability('question', 'partial', ['source-enabled', 'codex-app-server-control-socket', 'codex-app-server-attached'], 'request-resolved', ['codex-experimental-api-declared', 'codex-question-mode-unsupported', 'codex-question-attach-only', 'codex-question-first-responder-wins', 'codex-question-secret-not-claimed', 'codex-question-single-answer', 'codex-question-no-adoption-proof']),
      capability('reply', 'partial', ['source-enabled', 'codex-app-server-control-socket', 'codex-app-server-attached'], 'turn-outcome', ['codex-reply-transcript-turn-end-only', 'codex-reply-existing-thread-only', 'codex-reply-explicit-user-action', 'codex-reply-idle-check-not-atomic', 'codex-reply-no-auto-retry', 'codex-reply-text-immutable', 'codex-reply-unconfirmed-on-uncertainty', 'codex-reply-turn-outcome-not-delivery']),
      capability('receipt', 'unsupported', [], 'none', ['no-source-receipt']),
    ],
  },
  {
    source: 'dsh',
    label: 'DSH',
    capabilities: [
      capability('observe', 'supported', DSH_REQUIREMENTS, 'source-event', ['dsh-plugin-events-only', 'turn-or-run-ended-not-delivery']),
      capability('approval', 'supported', DSH_APPROVAL_REQUIREMENTS, 'source-ack', ['ack-not-delivery', 'dsh-native-fallback-on-timeout', 'dsh-unavailable-fallback-unverified']),
      capability('question', 'supported', DSH_QUESTION_REQUIREMENTS, 'source-ack', ['ack-not-delivery', 'dsh-native-fallback-on-timeout', 'dsh-plan-review-native', 'dsh-question-blocking-only', 'dsh-unavailable-fallback-unverified']),
      capability('reply', 'supported', DSH_REPLY_REQUIREMENTS, 'turn-end', ['dsh-accepted-not-complete', 'dsh-reply-turn-end-correlated', 'turn-or-run-ended-not-delivery']),
      capability('receipt', 'supported', DSH_RECEIPT_REQUIREMENTS, 'source-ack-or-turn-end', ['ack-not-delivery', 'turn-or-run-ended-not-delivery']),
    ],
  },
];

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/** Stable order: claude, codex, dsh; each source lists observe, approval, question, reply, receipt. */
export const SOURCE_CAPABILITY_MANIFEST: readonly SourceCapabilityManifestEntry[] = deepFreeze(RAW_MANIFEST);

/** Capability entries for a known source; unknown source returns undefined. */
export function sourceCapabilitiesFor(source: string): readonly SourceCapabilitySpecEntry[] | undefined {
  const entry = SOURCE_CAPABILITY_MANIFEST.find(item => item.source === source);
  return entry?.capabilities;
}

/** One capability entry for a source; unknown source or capability returns undefined. */
export function sourceCapabilityFor(source: string, capabilityName: string): SourceCapabilitySpecEntry | undefined {
  return sourceCapabilitiesFor(source)?.find(item => item.capability === capabilityName);
}

export function sourceCapabilityRequirementNote(code: SourceRequirementCode): string {
  return REQUIREMENT_NOTES[code];
}

export function sourceCapabilityLimitNote(code: SourceLimitCode): string {
  return LIMIT_NOTES[code];
}
