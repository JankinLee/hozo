/**
 * Codex app-server JSON-RPC foundation (observed against codex-cli 0.179.0).
 *
 * This module is a pure transport/protocol adapter and normalization layer. The daemon wires it only
 * through the attach-only approval/question bridges for explicit user decisions; this module itself
 * never writes ledger/capability state, never auto-answers or auto-accepts an approval, never returns
 * acceptForSession / execpolicy / network policy amendments, and never turns serverRequest/resolved or
 * item/completed into a "succeeded" receipt.
 *
 * Transport: `codex app-server --stdio` speaks JSONL. `jsonrpc` may be omitted on the wire; this
 * client sends the minimal verified envelope ({id, method, params} / {id, result}) without it.
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';

export const CODEX_APP_SERVER_MAX_LINE_CHARS = 4 * 1024 * 1024;
export const CODEX_APP_SERVER_REQUEST_TIMEOUT_MS = 30_000;
export const CODEX_APP_SERVER_CLOSE_GRACE_MS = 1_500;
export const CODEX_APP_SERVER_KILL_WAIT_MS = 1_500;

export const CODEX_COMMAND_APPROVAL_METHOD = 'item/commandExecution/requestApproval';
export const CODEX_FILE_CHANGE_APPROVAL_METHOD = 'item/fileChange/requestApproval';
export const CODEX_PERMISSIONS_APPROVAL_METHOD = 'item/permissions/requestApproval';
export const CODEX_USER_INPUT_METHOD = 'item/tool/requestUserInput';
export const CODEX_ELICITATION_METHOD = 'mcpServer/elicitation/request';

/** The complete set of approval decisions this adapter may ever send. No session-wide or policy-expanding decision. */
export const CODEX_SAFE_APPROVAL_DECISIONS = Object.freeze(['accept', 'decline', 'cancel'] as const);
export type CodexSafeApprovalDecision = (typeof CODEX_SAFE_APPROVAL_DECISIONS)[number];

/** Hozo's default clientInfo for app-server initialize. Callers may override it explicitly. */
export const DEFAULT_CODEX_CLIENT_INFO = Object.freeze({ name: 'hozo', title: 'Hozo', version: '1.1.0' });

export function codexAppServerArgs(): string[] {
  // Never `app-server proxy` (raw WS-over-UDS tunnel, not JSONL).
  return ['app-server', '--stdio'];
}

// ---------------------------------------------------------------------------
// Wire message types
// ---------------------------------------------------------------------------

export type CodexJsonRpcId = string | number;

export interface CodexJsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface CodexJsonRpcRequest {
  jsonrpc?: '2.0';
  id: CodexJsonRpcId;
  method: string;
  params?: unknown;
}

export interface CodexJsonRpcNotification {
  jsonrpc?: '2.0';
  method: string;
  params?: unknown;
}

export interface CodexJsonRpcResponse {
  jsonrpc?: '2.0';
  id: CodexJsonRpcId;
  result?: unknown;
  error?: CodexJsonRpcErrorObject;
}

export type CodexJsonRpcMessage = CodexJsonRpcRequest | CodexJsonRpcNotification | CodexJsonRpcResponse;

export interface CodexNotificationContext {
  method: string;
  params: unknown;
  /** The validated inbound object (may include fields such as emittedAtMs that the typed envelope omits). */
  raw: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Errors and protocol issue reporting
// ---------------------------------------------------------------------------

export interface CodexAppServerErrorOptions {
  requestId?: CodexJsonRpcId;
  method?: string;
  rpcCode?: number;
  data?: unknown;
  cause?: unknown;
}

export class CodexAppServerError extends Error {
  readonly code: string;
  readonly requestId?: CodexJsonRpcId;
  readonly method?: string;
  readonly rpcCode?: number;
  readonly data?: unknown;

  constructor(code: string, message: string, options: CodexAppServerErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'CodexAppServerError';
    this.code = code;
    if (options.requestId !== undefined) this.requestId = options.requestId;
    if (options.method !== undefined) this.method = options.method;
    if (options.rpcCode !== undefined) this.rpcCode = options.rpcCode;
    if (options.data !== undefined) this.data = options.data;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class CodexProtocolError extends CodexAppServerError {
  readonly fatal: boolean;
  constructor(code: string, message: string, fatal = true) {
    super(code, message);
    this.name = 'CodexProtocolError';
    this.fatal = fatal;
  }
}

export type CodexProtocolIssueKind =
  | 'invalid_json'
  | 'non_object_message'
  | 'line_too_long'
  | 'truncated_line'
  | 'invalid_message'
  | 'unknown_response_id'
  | 'notification_before_ready'
  | 'server_request_before_ready'
  | 'invalid_params'
  | 'invalid_response'
  | 'unsupported_server_request'
  | 'handler_error'
  | 'invalid_handler_result'
  | 'write_failed'
  | 'transport_closed'
  | 'transport_error';

export interface CodexProtocolIssue {
  kind: CodexProtocolIssueKind;
  message: string;
  fatal: boolean;
  method?: string;
  requestId?: CodexJsonRpcId;
}

function issueKindForCode(code: string): CodexProtocolIssueKind {
  switch (code) {
    case 'INVALID_JSON': return 'invalid_json';
    case 'NON_OBJECT_MESSAGE': return 'non_object_message';
    case 'LINE_TOO_LONG': return 'line_too_long';
    case 'TRUNCATED_LINE': return 'truncated_line';
    default: return 'invalid_message';
  }
}

// ---------------------------------------------------------------------------
// JSONL line parsing / framing
// ---------------------------------------------------------------------------

export type CodexLineParseResult =
  | { kind: 'empty' }
  | { kind: 'message'; message: CodexJsonRpcMessage }
  | { kind: 'error'; error: CodexProtocolError };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is CodexJsonRpcId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function jsonRpcIdKey(id: CodexJsonRpcId): string {
  return typeof id === 'number' ? 'n:' + String(id) : 's:' + id;
}

function validateInboundMessage(value: unknown): CodexJsonRpcMessage {
  if (!isPlainObject(value)) throw new CodexProtocolError('NON_OBJECT_MESSAGE', 'JSON-RPC message must be a JSON object');
  if (Object.prototype.hasOwnProperty.call(value, 'jsonrpc') && value.jsonrpc !== '2.0') {
    throw new CodexProtocolError('INVALID_MESSAGE', 'unsupported jsonrpc version');
  }
  const hasMethod = Object.prototype.hasOwnProperty.call(value, 'method');
  const hasId = Object.prototype.hasOwnProperty.call(value, 'id');
  if (hasMethod) {
    if (typeof value.method !== 'string' || value.method.length === 0) {
      throw new CodexProtocolError('INVALID_MESSAGE', 'method must be a non-empty string');
    }
    if (hasId) {
      if (!isJsonRpcId(value.id)) throw new CodexProtocolError('INVALID_MESSAGE', 'request id must be a string or finite number');
      return value as unknown as CodexJsonRpcRequest;
    }
    return value as unknown as CodexJsonRpcNotification;
  }
  if (!hasId || !isJsonRpcId(value.id)) {
    throw new CodexProtocolError('INVALID_MESSAGE', 'response must carry a string or finite numeric id');
  }
  const hasResult = Object.prototype.hasOwnProperty.call(value, 'result');
  const hasError = Object.prototype.hasOwnProperty.call(value, 'error');
  if (hasResult === hasError) {
    throw new CodexProtocolError('INVALID_MESSAGE', 'response must carry exactly one of result or error');
  }
  if (hasError) {
    const error = value.error;
    if (!isPlainObject(error) || typeof error.code !== 'number' || !Number.isFinite(error.code) || typeof error.message !== 'string') {
      throw new CodexProtocolError('INVALID_MESSAGE', 'error must be an object with numeric code and string message');
    }
  }
  return value as unknown as CodexJsonRpcResponse;
}

/**
 * Parse one JSONL line. Blank/whitespace-only lines are ignored. Every non-empty line must contain
 * exactly one JSON object; invalid JSON, non-objects, invalid envelopes and overlong lines are errors.
 */
export function parseCodexJsonRpcLine(
  rawLine: string,
  options: { maxLineChars?: number } = {},
): CodexLineParseResult {
  const maxLineChars = options.maxLineChars ?? CODEX_APP_SERVER_MAX_LINE_CHARS;
  if (typeof rawLine !== 'string') return { kind: 'error', error: new CodexProtocolError('INVALID_JSON', 'line is not text') };
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (line.trim() === '') return { kind: 'empty' };
  if (line.length > maxLineChars) {
    return { kind: 'error', error: new CodexProtocolError('LINE_TOO_LONG', 'line exceeds the configured maximum of ' + maxLineChars + ' characters') };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: 'error', error: new CodexProtocolError('INVALID_JSON', 'line is not valid JSON') };
  }
  try {
    return { kind: 'message', message: validateInboundMessage(parsed) };
  } catch (error) {
    if (error instanceof CodexProtocolError) return { kind: 'error', error };
    return { kind: 'error', error: new CodexProtocolError('INVALID_MESSAGE', 'invalid JSON-RPC message') };
  }
}

export interface CodexJsonlFramerOptions {
  maxLineChars?: number;
  onLine: (line: string) => void;
  onError: (error: CodexProtocolError) => void;
}

/**
 * Incremental JSONL framer for arbitrary stdout chunking (including chunks that split a line or a
 * multi-byte UTF-8 sequence, and chunks carrying several lines). It fails closed on the first
 * overlong/invalid frame and stops delivering further data; blank lines are ignored.
 */
export class CodexJsonlFramer {
  private readonly maxLineChars: number;
  private readonly onLine: (line: string) => void;
  private readonly onError: (error: CodexProtocolError) => void;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private buffer = '';
  private failed = false;
  private ended = false;

  constructor(options: CodexJsonlFramerOptions) {
    this.maxLineChars = options.maxLineChars ?? CODEX_APP_SERVER_MAX_LINE_CHARS;
    this.onLine = options.onLine;
    this.onError = options.onError;
  }

  get isFailed(): boolean { return this.failed; }
  get bufferedChars(): number { return this.buffer.length; }

  push(chunk: string | Uint8Array): void {
    if (this.failed || this.ended) return;
    let text: string;
    try {
      text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    } catch {
      this.fail('INVALID_MESSAGE', 'could not decode stdout chunk as UTF-8');
      return;
    }
    if (text.length > 0) this.consume(text);
  }

  /** Flush a trailing decoder sequence and reject a non-empty unterminated trailing line. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.failed) return;
    let tail = '';
    try { tail = this.decoder.decode(); } catch { this.fail('INVALID_MESSAGE', 'could not decode trailing stdout bytes as UTF-8'); return; }
    if (tail.length > 0) this.consume(tail);
    if (this.failed) return;
    if (this.buffer.trim().length > 0) {
      this.fail('TRUNCATED_LINE', 'stdout ended with an unterminated JSONL line');
      return;
    }
    this.buffer = '';
  }

  private consume(text: string): void {
    this.buffer += text;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) {
        // A pending terminating CR is not part of the line length; strip it before the overflow check
        // so an exactly-at-limit CRLF line split across chunks is not rejected spuriously.
        const pendingChars = this.buffer.endsWith('\r') ? this.buffer.length - 1 : this.buffer.length;
        if (pendingChars > this.maxLineChars) {
          this.fail('LINE_TOO_LONG', 'line exceeds the configured maximum of ' + this.maxLineChars + ' characters');
        }
        return;
      }
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.length > this.maxLineChars) {
        this.fail('LINE_TOO_LONG', 'line exceeds the configured maximum of ' + this.maxLineChars + ' characters');
        return;
      }
      if (line.trim() === '') continue;
      try { this.onLine(line); } catch { /* the consumer must never be able to crash the framer */ }
      if (this.failed) return;
    }
  }

  private fail(code: string, message: string): void {
    if (this.failed) return;
    this.failed = true;
    this.buffer = '';
    try { this.onError(new CodexProtocolError(code, message)); } catch { /* ignore consumer errors */ }
  }
}

// ---------------------------------------------------------------------------
// Business identity (LOCAL dedupe design, NOT a protocol-guaranteed idempotency key)
// ---------------------------------------------------------------------------

export interface CodexBusinessIdentityInput {
  method: string;
  threadId: string;
  turnId: string;
  itemId: string;
  approvalId?: string | null;
  kind?: string | null;
}

export interface CodexBusinessIdentity {
  source: 'codex';
  method: string;
  threadId: string;
  turnId: string;
  itemId: string;
  /** approvalId when present, otherwise the command approval kind, otherwise ''. */
  approvalId: string;
  kind: string;
}

/**
 * Build Hozo's local identity input for dedupe/stable ids. This is a local design choice for
 * Hozo bookkeeping only: Codex app-server does not define or guarantee a business idempotency key.
 * Command approvals without approvalId fall back to `kind`; retries can keep itemId but get a new
 * approvalId, so itemId alone must never be used for dedupe.
 */
export function codexBusinessIdentity(input: CodexBusinessIdentityInput): CodexBusinessIdentity {
  const kind = typeof input.kind === 'string' ? input.kind : '';
  const explicitApprovalId = typeof input.approvalId === 'string' && input.approvalId.length > 0 ? input.approvalId : '';
  return {
    source: 'codex',
    method: input.method,
    threadId: input.threadId,
    turnId: input.turnId,
    itemId: input.itemId,
    approvalId: explicitApprovalId || kind,
    kind,
  };
}

/** Canonical local key: a JSON array of [source, method, threadId, turnId, itemId, approvalId, kind]. */
export function codexBusinessKey(identity: CodexBusinessIdentity): string {
  return JSON.stringify([identity.source, identity.method, identity.threadId, identity.turnId, identity.itemId, identity.approvalId, identity.kind]);
}

/** Stable local id derived from the business key (`codex:` + 32 hex chars). Not a protocol id. */
export function codexBusinessId(identity: CodexBusinessIdentity): string {
  return 'codex:' + createHash('sha256').update(codexBusinessKey(identity)).digest('hex').slice(0, 32);
}

// ---------------------------------------------------------------------------
// Normalized event types
// ---------------------------------------------------------------------------

export interface CodexThread {
  id: string;
  sessionId: string;
  [key: string]: unknown;
}

export interface CodexItemChangeFact {
  path: string;
  kind: unknown;
  diff: string;
}

export interface CodexApprovalFacts {
  command?: string;
  cwd?: string;
  reason?: string;
  grantRoot?: string;
  environmentId?: string | null;
  commandActions?: unknown[];
  /** Labels from the server's availableDecisions (including unsafe labels as source facts). */
  serverAvailableDecisions?: string[];
  /** True when the server offered session-wide or policy-expanding decisions (never offered by Hozo). */
  hasExpansionOptions?: boolean;
  /** For item/fileChange/requestApproval, changes observed from a preceding fileChange item if any. */
  fileChanges?: CodexItemChangeFact[];
}

export interface CodexApprovalRequestEvent {
  type: 'approvalRequest';
  source: 'codex';
  experimental: false;
  method: typeof CODEX_COMMAND_APPROVAL_METHOD | typeof CODEX_FILE_CHANGE_APPROVAL_METHOD;
  /** Connection-scoped JSON-RPC id used only to reply on this connection. */
  jsonRpcId: CodexJsonRpcId;
  threadId: string;
  turnId: string;
  itemId: string;
  approvalId?: string;
  approvalKind?: string;
  startedAtMs: number;
  businessId: string;
  businessKey: string;
  identity: CodexBusinessIdentity;
  facts: CodexApprovalFacts;
  /** Safe choices only: accept / decline / cancel. Never acceptForSession or an amendment. */
  safeDecisions: CodexSafeApprovalDecision[];
  /** Observation only; this adapter performs no automatic decision. */
  automaticAction: 'none';
}

export interface CodexUserInputQuestionOption {
  label: string;
  description: string;
}

export interface CodexUserInputQuestion {
  id: string;
  header: string;
  question: string;
  options: CodexUserInputQuestionOption[];
  isOther: boolean;
  isSecret: boolean;
}

export interface CodexUserInputRequestEvent {
  type: 'userInputRequest';
  source: 'codex';
  /** item/tool/requestUserInput is experimental and is only delivered when experimentalApi was declared. */
  experimental: true;
  method: typeof CODEX_USER_INPUT_METHOD;
  jsonRpcId: CodexJsonRpcId;
  threadId: string;
  turnId: string;
  itemId: string;
  isBlocking: boolean;
  autoResolutionMs?: number;
  questions: CodexUserInputQuestion[];
  businessId: string;
  businessKey: string;
  identity: CodexBusinessIdentity;
  /** No answers are stored in the event and no automatic answer is ever produced. */
  automaticAction: 'none';
}

export interface CodexUnsupportedServerRequestEvent {
  type: 'unsupportedServerRequest';
  source: 'codex';
  method: string;
  jsonRpcId: CodexJsonRpcId;
  threadId?: string;
  turnId?: string;
  itemId?: string;
  reason: 'not_implemented_in_adapter' | 'unknown_method' | 'invalid_params';
  supported: false;
  automaticAction: 'none';
}

export interface CodexSourceSemantics {
  /** A source event is never a verified success/approval/completion receipt by itself. */
  provesSuccess: false;
  note: string;
}

export interface CodexServerRequestResolvedEvent {
  type: 'serverRequestResolved';
  source: 'codex';
  method: 'serverRequest/resolved';
  threadId: string;
  requestId: CodexJsonRpcId;
  semantics: CodexSourceSemantics;
}

export interface CodexItemCompletedEvent {
  type: 'itemCompleted';
  source: 'codex';
  method: 'item/completed';
  threadId: string;
  turnId: string;
  itemId: string;
  itemType: string;
  status?: string;
  command?: string;
  cwd?: string;
  exitCode?: number | null;
  changes?: CodexItemChangeFact[];
  text?: string;
  completedAtMs?: number;
  semantics: CodexSourceSemantics;
}

export interface CodexTurnErrorFact {
  message?: string;
  codexErrorInfo?: unknown;
}

export interface CodexTurnCompletedEvent {
  type: 'turnCompleted';
  source: 'codex';
  method: 'turn/completed';
  threadId: string;
  turnId: string;
  status: string;
  error?: CodexTurnErrorFact;
  semantics: CodexSourceSemantics;
}

export type CodexNormalizedEvent =
  | CodexApprovalRequestEvent
  | CodexUserInputRequestEvent
  | CodexUnsupportedServerRequestEvent
  | CodexServerRequestResolvedEvent
  | CodexItemCompletedEvent
  | CodexTurnCompletedEvent;

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

function assertRequiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CodexAppServerError('INVALID_PARAMS', 'missing or invalid ' + field);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new CodexAppServerError('INVALID_PARAMS', field + ' must be a string');
  return value;
}

function optionalFiniteNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new CodexAppServerError('INVALID_PARAMS', field + ' must be a finite number');
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new CodexAppServerError('INVALID_PARAMS', field + ' must be a boolean');
  return value;
}

export function isCodexSafeApprovalDecision(value: unknown): value is CodexSafeApprovalDecision {
  return value === 'accept' || value === 'decline' || value === 'cancel';
}

const KNOWN_APPROVAL_DECISION_LABELS = new Set([
  'accept', 'acceptForSession', 'acceptWithExecpolicyAmendment', 'applyNetworkPolicyAmendment', 'decline', 'cancel',
]);

function approvalDecisionLabel(value: unknown): string {
  if (typeof value === 'string') return KNOWN_APPROVAL_DECISION_LABELS.has(value) ? value : 'unknown';
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && KNOWN_APPROVAL_DECISION_LABELS.has(keys[0])) return keys[0];
  }
  return 'unknown';
}

export function projectCodexItemChangeFacts(value: unknown): CodexItemChangeFact[] {
  if (!Array.isArray(value)) throw new CodexAppServerError('INVALID_PARAMS', 'changes must be an array');
  return value.map((raw) => {
    if (!isPlainObject(raw)) throw new CodexAppServerError('INVALID_PARAMS', 'change entry must be an object');
    const path = assertRequiredString(raw.path, 'changes[].path');
    const diff = raw.diff === undefined || raw.diff === null ? '' : (typeof raw.diff === 'string' ? raw.diff : (() => { throw new CodexAppServerError('INVALID_PARAMS', 'changes[].diff must be a string'); })());
    return { path, kind: raw.kind === undefined ? null : raw.kind, diff };
  });
}

/** Normalize `item/commandExecution/requestApproval` or `item/fileChange/requestApproval`; null for other methods. */
export function normalizeCodexApprovalRequest(
  method: string,
  params: unknown,
  jsonRpcId: CodexJsonRpcId,
  options: { fileChanges?: CodexItemChangeFact[] } = {},
): CodexApprovalRequestEvent | null {
  if (method !== CODEX_COMMAND_APPROVAL_METHOD && method !== CODEX_FILE_CHANGE_APPROVAL_METHOD) return null;
  if (!isPlainObject(params)) throw new CodexAppServerError('INVALID_PARAMS', method + ' params must be an object');
  const threadId = assertRequiredString(params.threadId, 'threadId');
  const turnId = assertRequiredString(params.turnId, 'turnId');
  const itemId = assertRequiredString(params.itemId, 'itemId');
  if (typeof params.startedAtMs !== 'number' || !Number.isFinite(params.startedAtMs)) {
    throw new CodexAppServerError('INVALID_PARAMS', 'startedAtMs must be a finite number');
  }
  const startedAtMs = params.startedAtMs;
  let approvalId = optionalString(params.approvalId, 'approvalId');
  if (approvalId === '') approvalId = undefined;
  const kind = method === CODEX_COMMAND_APPROVAL_METHOD ? optionalString(params.kind, 'kind') : undefined;
  const facts: CodexApprovalFacts = {};
  const command = optionalString(params.command, 'command');
  if (command !== undefined) facts.command = command;
  const cwd = optionalString(params.cwd, 'cwd');
  if (cwd !== undefined) facts.cwd = cwd;
  const reason = optionalString(params.reason, 'reason');
  if (reason !== undefined) facts.reason = reason;
  const grantRoot = optionalString(params.grantRoot, 'grantRoot');
  if (grantRoot !== undefined) facts.grantRoot = grantRoot;
  if (params.environmentId !== undefined) {
    if (params.environmentId !== null && typeof params.environmentId !== 'string') {
      throw new CodexAppServerError('INVALID_PARAMS', 'environmentId must be a string or null');
    }
    facts.environmentId = params.environmentId as string | null;
  }
  if (params.commandActions !== undefined && params.commandActions !== null) {
    if (!Array.isArray(params.commandActions)) throw new CodexAppServerError('INVALID_PARAMS', 'commandActions must be an array');
    facts.commandActions = params.commandActions;
  }
  if (params.availableDecisions !== undefined && params.availableDecisions !== null) {
    if (!Array.isArray(params.availableDecisions)) throw new CodexAppServerError('INVALID_PARAMS', 'availableDecisions must be an array');
    const labels = params.availableDecisions.map(approvalDecisionLabel);
    facts.serverAvailableDecisions = labels;
    facts.hasExpansionOptions = labels.some((label) => label === 'acceptForSession' || label === 'acceptWithExecpolicyAmendment' || label === 'applyNetworkPolicyAmendment');
  }
  if (options.fileChanges && options.fileChanges.length > 0) {
    facts.fileChanges = options.fileChanges.map((change) => ({ path: change.path, kind: change.kind, diff: change.diff }));
  }
  const identity = codexBusinessIdentity({ method, threadId, turnId, itemId, approvalId, kind });
  const event: CodexApprovalRequestEvent = {
    type: 'approvalRequest',
    source: 'codex',
    experimental: false,
    method: method as CodexApprovalRequestEvent['method'],
    jsonRpcId,
    threadId,
    turnId,
    itemId,
    ...(approvalId !== undefined ? { approvalId } : {}),
    ...(kind !== undefined ? { approvalKind: kind } : {}),
    startedAtMs,
    businessId: codexBusinessId(identity),
    businessKey: codexBusinessKey(identity),
    identity,
    facts,
    safeDecisions: [...CODEX_SAFE_APPROVAL_DECISIONS],
    automaticAction: 'none',
  };
  return event;
}

/** Normalize experimental `item/tool/requestUserInput` params. Never includes answers. */
export function normalizeCodexUserInputRequest(params: unknown, jsonRpcId: CodexJsonRpcId): CodexUserInputRequestEvent {
  if (!isPlainObject(params)) throw new CodexAppServerError('INVALID_PARAMS', 'requestUserInput params must be an object');
  const threadId = assertRequiredString(params.threadId, 'threadId');
  const turnId = assertRequiredString(params.turnId, 'turnId');
  const itemId = assertRequiredString(params.itemId, 'itemId');
  const isBlocking = optionalBoolean(params.isBlocking, 'isBlocking') ?? false;
  const autoResolutionMs = optionalFiniteNumber(params.autoResolutionMs, 'autoResolutionMs');
  if (!Array.isArray(params.questions) || params.questions.length === 0) {
    throw new CodexAppServerError('INVALID_PARAMS', 'questions must be a non-empty array');
  }
  const ids = new Set<string>();
  const questions: CodexUserInputQuestion[] = params.questions.map((raw, index) => {
    if (!isPlainObject(raw)) throw new CodexAppServerError('INVALID_PARAMS', 'questions[' + index + '] must be an object');
    const id = assertRequiredString(raw.id, 'questions[' + index + '].id');
    if (ids.has(id)) throw new CodexAppServerError('INVALID_PARAMS', 'questions contain a duplicate id');
    ids.add(id);
    if (typeof raw.header !== 'string') throw new CodexAppServerError('INVALID_PARAMS', 'questions[' + index + '].header must be a string');
    if (typeof raw.question !== 'string') throw new CodexAppServerError('INVALID_PARAMS', 'questions[' + index + '].question must be a string');
    const isOther = optionalBoolean(raw.isOther, 'questions[' + index + '].isOther') ?? false;
    const isSecret = optionalBoolean(raw.isSecret, 'questions[' + index + '].isSecret') ?? false;
    const options: CodexUserInputQuestionOption[] = [];
    if (raw.options !== undefined && raw.options !== null) {
      if (!Array.isArray(raw.options)) throw new CodexAppServerError('INVALID_PARAMS', 'questions[' + index + '].options must be an array or null');
      for (const option of raw.options) {
        if (!isPlainObject(option)) throw new CodexAppServerError('INVALID_PARAMS', 'question option must be an object');
        const label = assertRequiredString(option.label, 'option.label');
        const description = option.description === undefined || option.description === null ? '' : (typeof option.description === 'string' ? option.description : (() => { throw new CodexAppServerError('INVALID_PARAMS', 'option.description must be a string'); })());
        options.push({ label, description });
      }
    }
    return { id, header: raw.header, question: raw.question, options, isOther, isSecret };
  });
  const identity = codexBusinessIdentity({ method: CODEX_USER_INPUT_METHOD, threadId, turnId, itemId });
  return {
    type: 'userInputRequest',
    source: 'codex',
    experimental: true,
    method: CODEX_USER_INPUT_METHOD,
    jsonRpcId,
    threadId,
    turnId,
    itemId,
    isBlocking,
    ...(autoResolutionMs !== undefined ? { autoResolutionMs } : {}),
    questions,
    businessId: codexBusinessId(identity),
    businessKey: codexBusinessKey(identity),
    identity,
    automaticAction: 'none',
  };
}

const RESOLVED_NOTE = 'serverRequest/resolved only says the server resolved or cleaned up the pending request (it can also be cleared by turn start/completion/interruption); it does not prove an approval, execution, answer adoption or work success.';
const ITEM_NOTE = 'item/completed is a source lifecycle observation; its status is not verified work delivery and is not turned into a Hozo success receipt.';
const TURN_NOTE = 'turn/completed only reports that the turn ended with the given status; it does not prove the work was delivered or verified.';

/** Normalize the source notifications Hozo treats as evidence facts. Returns null for unrelated notifications. */
export function normalizeCodexServerNotification(method: string, params: unknown): CodexNormalizedEvent | null {
  if (method === 'serverRequest/resolved') {
    if (!isPlainObject(params)) throw new CodexAppServerError('INVALID_PARAMS', 'serverRequest/resolved params must be an object');
    const threadId = assertRequiredString(params.threadId, 'threadId');
    if (!isJsonRpcId(params.requestId)) throw new CodexAppServerError('INVALID_PARAMS', 'requestId must be a string or finite number');
    return { type: 'serverRequestResolved', source: 'codex', method: 'serverRequest/resolved', threadId, requestId: params.requestId, semantics: { provesSuccess: false, note: RESOLVED_NOTE } };
  }
  if (method === 'item/completed') {
    if (!isPlainObject(params)) throw new CodexAppServerError('INVALID_PARAMS', 'item/completed params must be an object');
    const threadId = assertRequiredString(params.threadId, 'threadId');
    const turnId = assertRequiredString(params.turnId, 'turnId');
    if (!isPlainObject(params.item)) throw new CodexAppServerError('INVALID_PARAMS', 'item must be an object');
    const item = params.item;
    const itemId = assertRequiredString(item.id, 'item.id');
    const itemType = assertRequiredString(item.type, 'item.type');
    const event: CodexItemCompletedEvent = {
      type: 'itemCompleted',
      source: 'codex',
      method: 'item/completed',
      threadId,
      turnId,
      itemId,
      itemType,
      semantics: { provesSuccess: false, note: ITEM_NOTE },
    };
    if (typeof item.status === 'string') event.status = item.status;
    if (typeof item.command === 'string') event.command = item.command;
    if (typeof item.cwd === 'string') event.cwd = item.cwd;
    if (item.exitCode === null || (typeof item.exitCode === 'number' && Number.isFinite(item.exitCode))) event.exitCode = item.exitCode as number | null;
    if (typeof item.text === 'string') event.text = item.text;
    if (itemType === 'fileChange' || Array.isArray(item.changes)) event.changes = projectCodexItemChangeFacts(item.changes);
    const completedAtMs = optionalFiniteNumber(params.completedAtMs, 'completedAtMs');
    if (completedAtMs !== undefined) event.completedAtMs = completedAtMs;
    return event;
  }
  if (method === 'turn/completed') {
    if (!isPlainObject(params)) throw new CodexAppServerError('INVALID_PARAMS', 'turn/completed params must be an object');
    const threadId = assertRequiredString(params.threadId, 'threadId');
    if (!isPlainObject(params.turn)) throw new CodexAppServerError('INVALID_PARAMS', 'turn must be an object');
    const turn = params.turn;
    const turnId = assertRequiredString(turn.id, 'turn.id');
    const status = assertRequiredString(turn.status, 'turn.status');
    const event: CodexTurnCompletedEvent = { type: 'turnCompleted', source: 'codex', method: 'turn/completed', threadId, turnId, status, semantics: { provesSuccess: false, note: TURN_NOTE } };
    if (isPlainObject(turn.error)) {
      const error: CodexTurnErrorFact = {};
      if (typeof turn.error.message === 'string') error.message = turn.error.message;
      if (turn.error.codexErrorInfo !== undefined) error.codexErrorInfo = turn.error.codexErrorInfo;
      event.error = error;
    }
    return event;
  }
  return null;
}

/** Make a structured unsupported-server-request event; only extracts safe identity strings from params. */
function makeUnsupportedServerRequestEvent(
  method: string,
  jsonRpcId: CodexJsonRpcId,
  params: unknown,
  reason: CodexUnsupportedServerRequestEvent['reason'],
): CodexUnsupportedServerRequestEvent {
  const event: CodexUnsupportedServerRequestEvent = { type: 'unsupportedServerRequest', source: 'codex', method, jsonRpcId, reason, supported: false, automaticAction: 'none' };
  if (isPlainObject(params)) {
    if (typeof params.threadId === 'string' && params.threadId.length > 0) event.threadId = params.threadId;
    if (typeof params.turnId === 'string' && params.turnId.length > 0) event.turnId = params.turnId;
    if (typeof params.itemId === 'string' && params.itemId.length > 0) event.itemId = params.itemId;
  }
  return event;
}

export type CodexUserInputAnswers = Record<string, { answers: string[] }>;

/**
 * Validate the `answers` map shape for item/tool/requestUserInput: { questionId: { answers: string[] } }.
 * Error messages never include answer contents or secret values. Keys must match requested question ids
 * when questions are provided. Completeness (every question answered) is left to the caller/daemon slice.
 */
export function validateCodexUserInputAnswers(answers: unknown, questions?: ReadonlyArray<{ id: string }>): CodexUserInputAnswers {
  if (!isPlainObject(answers)) throw new CodexAppServerError('INVALID_USER_INPUT_ANSWERS', 'answers must be an object keyed by question id');
  const known = questions ? new Set(questions.map((question) => question.id)) : undefined;
  const keys = Object.keys(answers);
  if (keys.length === 0 && questions && questions.length > 0) {
    throw new CodexAppServerError('INVALID_USER_INPUT_ANSWERS', 'at least one answer is required for a question request');
  }
  const out: CodexUserInputAnswers = Object.create(null) as CodexUserInputAnswers;
  for (const key of keys) {
    if (key.length === 0) throw new CodexAppServerError('INVALID_USER_INPUT_ANSWERS', 'answer key must be a non-empty question id');
    if (known && !known.has(key)) throw new CodexAppServerError('INVALID_USER_INPUT_ANSWERS', 'answer key does not match a requested question id');
    const value = answers[key];
    if (!isPlainObject(value)) throw new CodexAppServerError('INVALID_USER_INPUT_ANSWERS', 'each answer must be an object with an answers array');
    if (Object.keys(value).some((field) => field !== 'answers')) throw new CodexAppServerError('INVALID_USER_INPUT_ANSWERS', 'answer entries may only contain answers');
    if (!Array.isArray(value.answers)) throw new CodexAppServerError('INVALID_USER_INPUT_ANSWERS', 'answer.answers must be an array of strings');
    const list: string[] = [];
    for (const item of value.answers) {
      if (typeof item !== 'string') throw new CodexAppServerError('INVALID_USER_INPUT_ANSWERS', 'answer.answers must be an array of strings');
      list.push(item);
    }
    out[key] = { answers: list };
  }
  return out;
}

export interface CodexSourceEventCorrelation {
  requestId: CodexJsonRpcId;
  threadId: string;
  resolved: boolean;
  resolvedEvents: CodexServerRequestResolvedEvent[];
  itemCompletion?: CodexItemCompletedEvent;
  turnCompletion?: CodexTurnCompletedEvent;
  /** Never true: resolved alone (or any single source event) is not success. */
  provesSuccess: false;
  note: string;
}

/**
 * Pure correlation helper: joins serverRequest/resolved by requestId+threadId, item/completed by
 * threadId+turnId+itemId and turn/completed by threadId+turnId. It never turns resolved into
 * succeeded, and the returned provesSuccess is always false; callers must interpret source statuses.
 */
export function correlateCodexSourceEvents(
  request: CodexApprovalRequestEvent | CodexUserInputRequestEvent,
  events: Iterable<CodexNormalizedEvent>,
): CodexSourceEventCorrelation {
  const resolvedEvents: CodexServerRequestResolvedEvent[] = [];
  let itemCompletion: CodexItemCompletedEvent | undefined;
  let turnCompletion: CodexTurnCompletedEvent | undefined;
  const requestKey = jsonRpcIdKey(request.jsonRpcId);
  for (const event of events) {
    if (event.type === 'serverRequestResolved') {
      if (event.threadId === request.threadId && jsonRpcIdKey(event.requestId) === requestKey) resolvedEvents.push(event);
    } else if (event.type === 'itemCompleted') {
      if (event.threadId === request.threadId && event.turnId === request.turnId && event.itemId === request.itemId) itemCompletion = event;
    } else if (event.type === 'turnCompleted') {
      if (event.threadId === request.threadId && event.turnId === request.turnId) turnCompletion = event;
    }
  }
  return {
    requestId: request.jsonRpcId,
    threadId: request.threadId,
    resolved: resolvedEvents.length > 0,
    resolvedEvents,
    ...(itemCompletion ? { itemCompletion } : {}),
    ...(turnCompletion ? { turnCompletion } : {}),
    provesSuccess: false,
    note: 'Correlation only: resolved/item.completed/turn.completed are source facts and do not establish approval, execution or verified work success.',
  };
}

export function codexTextInput(text: string): { type: 'text'; text: string } {
  return { type: 'text', text };
}

// ---------------------------------------------------------------------------
// Transport interface and stdio transport
// ---------------------------------------------------------------------------

export interface CodexTransportCloseInfo {
  reason: 'exit' | 'error' | 'closed';
  code?: number | null;
  signal?: NodeJS.Signals | string | null;
  error?: Error;
}

export interface CodexTransportCloseOptions {
  timeoutMs?: number;
  killWaitMs?: number;
}

export interface CodexTransport {
  /** Write a complete JSONL line (including trailing newline). */
  write(data: string): void | Promise<void>;
  onData(handler: (chunk: string | Uint8Array) => void): () => void;
  onClose(handler: (info: CodexTransportCloseInfo) => void): () => void;
  /** Optional diagnostic stderr stream; never parsed as protocol data. */
  onStderr?(handler: (chunk: string) => void): () => void;
  close(options?: CodexTransportCloseOptions): Promise<void> | void;
  readonly pid?: number;
}

export interface CodexStdioSpawnOptions {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  shell: false;
  windowsHide: true;
  stdio: ['pipe', 'pipe', 'pipe'];
  detached?: boolean;
}

export type CodexSpawnFn = (exe: string, args: string[], options: CodexStdioSpawnOptions) => ChildProcess;

/**
 * Resolve a native Codex CLI executable. On Windows, PATH usually carries only .cmd/.ps1 shims
 * (and a POSIX shell shim) which cannot be spawned with shell:false, so the npm-installed native
 * vendor binary is preferred before scanning PATH for codex.exe.
 */
export function resolveCodexExe(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.HOZO_CODEX_BIN === 'string' ? env.HOZO_CODEX_BIN.trim() : '';
  if (override) return override;
  const home = env.USERPROFILE || env.HOME || homedir();
  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    const pkg = process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64';
    const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    candidates.push(join(appData, 'npm', 'node_modules', '@openai', 'codex', 'node_modules', '@openai', pkg, 'vendor', triple, 'bin', 'codex.exe'));
    const pathValue = env.PATH || env.Path || '';
    for (const entry of pathValue.split(';')) {
      const dir = entry.trim().replace(/^"|"$/g, '');
      if (dir) candidates.push(join(dir, 'codex.exe'));
    }
  } else {
    candidates.push(join(home, '.local', 'bin', 'codex'), '/usr/local/bin/codex', '/opt/homebrew/bin/codex');
    const pathValue = env.PATH || '';
    for (const entry of pathValue.split(':')) {
      const dir = entry.trim();
      if (dir) candidates.push(join(dir, 'codex'));
    }
  }
  for (const candidate of candidates) {
    try { if (existsSync(candidate) && statSync(candidate).isFile()) return candidate; } catch { /* keep searching */ }
  }
  throw new CodexAppServerError('CODEX_CLI_NOT_FOUND', 'Codex CLI executable not found; set HOZO_CODEX_BIN');
}

export interface CodexStdioTransportOptions {
  exe?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: CodexSpawnFn;
  closeGraceMs?: number;
  closeKillWaitMs?: number;
}

export interface CodexStdioTransport extends CodexTransport {
  readonly pid: number | undefined;
  readonly exe: string;
  readonly args: readonly string[];
}

async function killCodexProcessTree(child: ChildProcess, env: NodeJS.ProcessEnv, waitMs: number): Promise<void> {
  const pid = child.pid;
  if (!pid) { try { child.kill(); } catch { /* already gone */ } return; }
  if (process.platform === 'win32') {
    const sysRoot = env.SystemRoot || env.windir || process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const absolute = join(sysRoot, 'System32', 'taskkill.exe');
    const taskkillExe = existsSync(absolute) ? absolute : 'taskkill';
    let taskkill: ChildProcess | undefined;
    let failed = false;
    try {
      taskkill = nodeSpawn(taskkillExe, ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', shell: false });
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        const timer = setTimeout(done, Math.min(Math.max(waitMs, 500), 5000));
        timer.unref?.();
        taskkill!.once('error', () => { failed = true; done(); });
        taskkill!.once('close', done);
      });
    } catch { failed = true; }
    if (!failed && taskkill && taskkill.exitCode !== 0) failed = true;
    if (failed) {
      try { if (taskkill && taskkill.exitCode === null) taskkill.kill(); } catch { /* best effort */ }
      try { child.kill(); } catch { /* best effort */ }
    }
    return;
  }
  // POSIX: the child is spawned detached (own process group) so kill the whole group; fall back to child.kill.
  try { process.kill(-pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* best effort */ } }
}

/**
 * Create the real stdio transport: spawn `codex app-server --stdio` with shell:false, pipe stdio,
 * forward stdout chunks only as protocol data and stderr only to diagnostic subscribers. close()
 * ends stdin, waits a grace period, then terminates the process tree (taskkill /t /f on Windows).
 */
export function createCodexStdioTransport(options: CodexStdioTransportOptions = {}): CodexStdioTransport {
  const env: NodeJS.ProcessEnv = options.env ? { ...process.env, ...options.env } : { ...process.env };
  const exe = options.exe ?? resolveCodexExe(env);
  const args = [...(options.args ?? codexAppServerArgs())];
  const spawnFn: CodexSpawnFn = options.spawnFn ?? ((command, argv, spawnOptions) => nodeSpawn(command, argv, spawnOptions));
  const closeGraceMs = options.closeGraceMs ?? CODEX_APP_SERVER_CLOSE_GRACE_MS;
  const closeKillWaitMs = options.closeKillWaitMs ?? CODEX_APP_SERVER_KILL_WAIT_MS;
  const spawnOptions: CodexStdioSpawnOptions = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(process.platform !== 'win32' ? { detached: true } : {}),
  };
  let child: ChildProcess;
  try {
    child = spawnFn(exe, args, spawnOptions);
  } catch (error) {
    throw new CodexAppServerError('SPAWN_FAILED', 'failed to spawn Codex app-server', { cause: error });
  }
  const dataHandlers = new Set<(chunk: string | Uint8Array) => void>();
  const closeHandlers = new Set<(info: CodexTransportCloseInfo) => void>();
  const stderrHandlers = new Set<(chunk: string) => void>();
  let exited = false;
  let closeNotified = false;
  let closing = false;
  let closePromise: Promise<void> | undefined;
  const exitWaiters = new Set<() => void>();
  const markExited = () => { exited = true; for (const waiter of [...exitWaiters]) waiter(); };
  const notifyClose = (info: CodexTransportCloseInfo) => {
    if (closeNotified) return;
    closeNotified = true;
    markExited();
    for (const handler of [...closeHandlers]) {
      try { handler(info); } catch { /* consumer errors must not crash transport */ }
    }
  };
  child.stdout?.on('data', (chunk: Buffer | string) => {
    if (closeNotified) return;
    for (const handler of [...dataHandlers]) {
      try { handler(chunk); } catch { /* consumer errors must not break the stream */ }
    }
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    for (const handler of [...stderrHandlers]) {
      try { handler(text); } catch { /* diagnostics must not break the stream */ }
    }
  });
  child.stdin?.on('error', () => {
    // Broken stdin must not crash with an unhandled error and must not pretend the process exited:
    // request full close (grace + process-tree kill) and let the child 'close' event notify the client.
    if (!closing) void Promise.resolve().then(() => transport.close()).catch(() => undefined);
  });
  child.on('error', (error: Error) => notifyClose({ reason: 'error', error }));
  child.on('close', (code: number | null, signal: NodeJS.Signals | null) => notifyClose({ reason: 'exit', code, signal }));
  const waitForExit = (ms: number): Promise<boolean> => {
    if (exited) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (value: boolean) => { if (!settled) { settled = true; clearTimeout(timer); exitWaiters.delete(waiter); resolve(value); } };
      const waiter = () => done(true);
      const timer = setTimeout(() => done(false), ms);
      timer.unref?.();
      exitWaiters.add(waiter);
    });
  };
  const transport: CodexStdioTransport = {
    get pid() { return child.pid; },
    exe,
    args,
    write(data: string): void {
      if (closeNotified || closing) throw new CodexAppServerError('TRANSPORT_CLOSED', 'Codex app-server stdin is closed');
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || !stdin.writable) throw new CodexAppServerError('TRANSPORT_CLOSED', 'Codex app-server stdin is not writable');
      try { stdin.write(data, 'utf8'); } catch (error) { throw new CodexAppServerError('WRITE_FAILED', 'failed to write to Codex app-server stdin', { cause: error }); }
    },
    onData(handler) { dataHandlers.add(handler); return () => dataHandlers.delete(handler); },
    onClose(handler) { closeHandlers.add(handler); return () => closeHandlers.delete(handler); },
    onStderr(handler) { stderrHandlers.add(handler); return () => stderrHandlers.delete(handler); },
    close(closeOptions?: CodexTransportCloseOptions): Promise<void> {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        const graceMs = closeOptions?.timeoutMs ?? closeGraceMs;
        const killWaitMs = closeOptions?.killWaitMs ?? closeKillWaitMs;
        try { child.stdin?.end(); } catch { /* already closed */ }
        if (exited || (await waitForExit(graceMs))) return;
        await killCodexProcessTree(child, env, killWaitMs);
        await waitForExit(killWaitMs);
      })();
      return closePromise;
    },
  };
  return transport;
}

// ---------------------------------------------------------------------------
// App-server client
// ---------------------------------------------------------------------------

export interface CodexClientInfo {
  name: string;
  title: string | null;
  version: string;
}

export interface CodexInitializeResponse {
  userAgent: string;
  codexHome: string;
  platformFamily: string;
  platformOs: string;
  [key: string]: unknown;
}

export interface CodexThreadStartParams {
  cwd?: string;
  approvalPolicy?: string | Record<string, unknown>;
  sandbox?: string;
  model?: string;
  modelProvider?: string;
  ephemeral?: boolean;
  [key: string]: unknown;
}

export interface CodexThreadStartResponse { thread: CodexThread; [key: string]: unknown; }
export interface CodexThreadResumeParams { threadId: string; [key: string]: unknown; }
export interface CodexThreadResumeResponse { thread: CodexThread; [key: string]: unknown; }
export interface CodexTurnInput { type: string; [key: string]: unknown; }
export interface CodexTurnStartParams { threadId: string; input: CodexTurnInput[]; [key: string]: unknown; }
export interface CodexTurnStartResponse { turn: { id: string; [key: string]: unknown }; [key: string]: unknown; }
export interface CodexTurnSteerParams { threadId: string; input: CodexTurnInput[]; expectedTurnId: string; [key: string]: unknown; }
export interface CodexTurnSteerResponse { turnId: string; [key: string]: unknown; }
export interface CodexThreadLoadedListParams { cursor?: string | null; limit?: number | null; }
export interface CodexThreadLoadedListResponse { data: string[]; nextCursor: string | null; [key: string]: unknown; }
export interface CodexThreadReadParams { threadId: string; includeTurns?: boolean; }
export interface CodexThreadReadResponse { thread: Record<string, unknown>; [key: string]: unknown; }
export interface CodexThreadUnsubscribeResponse { status: string; [key: string]: unknown; }

export type CodexAppServerState = 'idle' | 'initializing' | 'ready' | 'closing' | 'closed' | 'failed';

export interface CodexClientCloseInfo {
  state: 'closed' | 'failed';
  error?: CodexAppServerError;
  transport?: CodexTransportCloseInfo;
}

export interface CodexAppServerClientOptions {
  clientInfo?: Partial<CodexClientInfo>;
  /** Explicit opt-in only: experimentalApi=true declares experimental capabilities (e.g. requestUserInput). */
  experimentalApi?: boolean;
  requestTimeoutMs?: number;
  maxLineChars?: number;
  unhandledServerRequestPolicy?: 'safe-refusal' | 'defer';
  onEvent?: (event: CodexNormalizedEvent) => void;
  onNotification?: (notification: CodexNotificationContext) => void;
  onProtocolIssue?: (issue: CodexProtocolIssue) => void;
  /** stderr diagnostics only. Never treated as protocol input; may contain server log lines. */
  onDiagnostic?: (chunk: string) => void;
  onClose?: (info: CodexClientCloseInfo) => void;
}

export type CodexServerRequestOutcome =
  | { kind: 'result'; result: unknown }
  | { kind: 'error'; code: number; message: string; data?: unknown }
  | { kind: 'handled' };

export interface CodexServerRequestContext {
  method: string;
  jsonRpcId: CodexJsonRpcId;
  params: unknown;
  /** Normalized approval / userInput / unsupported event, when the method is recognized. */
  event: CodexNormalizedEvent | null;
}

export type CodexServerRequestHandler = (request: CodexServerRequestContext) => CodexServerRequestOutcome | void | Promise<CodexServerRequestOutcome | void>;

interface PendingClientRequest {
  key: string;
  id: CodexJsonRpcId;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

interface PendingServerRequest {
  key: string;
  jsonRpcId: CodexJsonRpcId;
  method: string;
  threadId?: string;
  turnId?: string;
  itemId?: string;
  event: CodexNormalizedEvent;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

function normalizeClientInfo(partial?: Partial<CodexClientInfo>): CodexClientInfo {
  return {
    name: partial?.name ?? DEFAULT_CODEX_CLIENT_INFO.name,
    title: partial?.title === undefined ? DEFAULT_CODEX_CLIENT_INFO.title : partial.title,
    version: partial?.version ?? DEFAULT_CODEX_CLIENT_INFO.version,
  };
}

function validateInitializeResponse(result: unknown): CodexInitializeResponse {
  if (!isPlainObject(result)) throw new CodexAppServerError('INVALID_RESPONSE', 'initialize result must be an object');
  for (const field of ['userAgent', 'codexHome', 'platformFamily', 'platformOs']) {
    if (typeof result[field] !== 'string') throw new CodexAppServerError('INVALID_RESPONSE', 'initialize result field ' + field + ' must be a string');
  }
  return result as CodexInitializeResponse;
}

function requireThreadResult(method: string, result: unknown): CodexThread {
  if (!isPlainObject(result) || !isPlainObject(result.thread)) throw new CodexAppServerError('INVALID_RESPONSE', method + ' result must contain a thread object');
  const thread = result.thread;
  if (typeof thread.id !== 'string' || thread.id.length === 0) throw new CodexAppServerError('INVALID_RESPONSE', method + ' thread.id must be a non-empty string');
  if (typeof thread.sessionId !== 'string' || thread.sessionId.length === 0) throw new CodexAppServerError('INVALID_RESPONSE', method + ' thread.sessionId must be a non-empty string');
  return thread as CodexThread;
}

function requireTurnResult(method: string, result: unknown): { id: string; [key: string]: unknown } {
  if (!isPlainObject(result) || !isPlainObject(result.turn)) throw new CodexAppServerError('INVALID_RESPONSE', method + ' result must contain a turn object');
  const turn = result.turn;
  if (typeof turn.id !== 'string' || turn.id.length === 0) throw new CodexAppServerError('INVALID_RESPONSE', method + ' turn.id must be a non-empty string');
  return turn as { id: string; [key: string]: unknown };
}

export class CodexAppServerClient {
  private readonly transport: CodexTransport;
  private readonly clientInfo: CodexClientInfo;
  private readonly experimentalApiOption: boolean;
  private readonly requestTimeoutMs: number;
  private readonly maxLineChars: number;
  private readonly unhandledServerRequestPolicy: 'safe-refusal' | 'defer';
  private readonly onEventOption?: (event: CodexNormalizedEvent) => void;
  private readonly onNotificationOption?: (notification: CodexNotificationContext) => void;
  private readonly onProtocolIssueOption?: (issue: CodexProtocolIssue) => void;
  private readonly onDiagnosticOption?: (chunk: string) => void;
  private readonly closeListeners = new Set<(info: CodexClientCloseInfo) => void>();
  private readonly eventListeners = new Set<(event: CodexNormalizedEvent) => void>();
  private readonly notificationListeners = new Set<(notification: CodexNotificationContext) => void>();
  private readonly serverRequestHandlers = new Map<string, CodexServerRequestHandler>();
  private readonly pendingRequests = new Map<string, PendingClientRequest>();
  private readonly pendingServerRequests = new Map<string, PendingServerRequest>();
  private readonly fileChangesByItem = new Map<string, CodexItemChangeFact[]>();
  private readonly framer: CodexJsonlFramer;
  private readonly unsubscribers: Array<() => void> = [];
  private stateValue: CodexAppServerState = 'idle';
  private nextRequestId = 1;
  private initializedNotificationSent = false;
  private experimentalDeclared = false;
  private finalized = false;
  private closingPromise?: Promise<void>;
  private transportClosePromise?: Promise<void>;

  constructor(transport: CodexTransport, options: CodexAppServerClientOptions = {}) {
    this.transport = transport;
    this.clientInfo = normalizeClientInfo(options.clientInfo);
    this.experimentalApiOption = options.experimentalApi === true;
    this.requestTimeoutMs = options.requestTimeoutMs ?? CODEX_APP_SERVER_REQUEST_TIMEOUT_MS;
    this.maxLineChars = options.maxLineChars ?? CODEX_APP_SERVER_MAX_LINE_CHARS;
    this.unhandledServerRequestPolicy = options.unhandledServerRequestPolicy ?? 'safe-refusal';
    this.onEventOption = options.onEvent;
    this.onNotificationOption = options.onNotification;
    this.onProtocolIssueOption = options.onProtocolIssue;
    this.onDiagnosticOption = options.onDiagnostic;
    if (options.onClose) this.closeListeners.add(options.onClose);
    this.framer = new CodexJsonlFramer({
      maxLineChars: this.maxLineChars,
      onLine: (line) => this.handleLine(line),
      onError: (error) => this.handleFramingError(error),
    });
    this.unsubscribers.push(transport.onData((chunk) => {
      if (this.stateValue === 'closing' || this.stateValue === 'closed' || this.stateValue === 'failed') return;
      this.framer.push(chunk);
    }));
    this.unsubscribers.push(transport.onClose((info) => this.handleTransportClose(info)));
    if (transport.onStderr) {
      this.unsubscribers.push(transport.onStderr((chunk) => {
        try { this.onDiagnosticOption?.(chunk); } catch { /* diagnostics are best effort */ }
      }));
    }
  }

  get state(): CodexAppServerState { return this.stateValue; }
  get ready(): boolean { return this.stateValue === 'ready'; }
  get initializedSent(): boolean { return this.initializedNotificationSent; }
  /** True only when the caller explicitly opted into experimentalApi and initialize completed. */
  get experimentalApiDeclared(): boolean { return this.experimentalDeclared; }
  get pid(): number | undefined { return this.transport.pid; }

  onEvent(handler: (event: CodexNormalizedEvent) => void): () => void {
    this.eventListeners.add(handler);
    return () => { this.eventListeners.delete(handler); };
  }

  onNotification(handler: (notification: CodexNotificationContext) => void): () => void {
    this.notificationListeners.add(handler);
    return () => { this.notificationListeners.delete(handler); };
  }

  onClose(handler: (info: CodexClientCloseInfo) => void): () => void {
    this.closeListeners.add(handler);
    return () => { this.closeListeners.delete(handler); };
  }

  /** Register the handler for one server-request method. A method has at most one handler; re-registering replaces it. */
  onServerRequest(method: string, handler: CodexServerRequestHandler): () => void {
    this.serverRequestHandlers.set(method, handler);
    return () => { if (this.serverRequestHandlers.get(method) === handler) this.serverRequestHandlers.delete(method); };
  }

  /** Send initialize, wait for its result, then send the `initialized` notification; ready only afterwards. */
  async initialize(): Promise<CodexInitializeResponse> {
    if (this.stateValue === 'initializing' || this.stateValue === 'ready') {
      throw new CodexAppServerError('ALREADY_INITIALIZED', 'Codex app-server client is already initialized');
    }
    if (this.stateValue !== 'idle') throw new CodexAppServerError('CLOSED', 'Codex app-server client is closed');
    this.stateValue = 'initializing';
    const params = {
      clientInfo: { name: this.clientInfo.name, title: this.clientInfo.title, version: this.clientInfo.version },
      capabilities: { experimentalApi: this.experimentalApiOption },
    };
    try {
      const result = await this.sendRequestInternal('initialize', params, this.requestTimeoutMs);
      const response = validateInitializeResponse(result);
      if (this.finalized) throw new CodexAppServerError('CLOSED', 'Codex app-server client closed during initialize');
      await this.writeLine(this.serializeMessage({ method: 'initialized', params: {} }));
      if (this.finalized) throw new CodexAppServerError('CLOSED', 'Codex app-server client closed during initialize');
      this.initializedNotificationSent = true;
      this.experimentalDeclared = this.experimentalApiOption;
      this.stateValue = 'ready';
      return response;
    } catch (error) {
      const failure = error instanceof CodexAppServerError
        ? error
        : new CodexAppServerError('INITIALIZE_FAILED', error instanceof Error ? error.message : 'initialize failed', { cause: error });
      if (!this.finalized) this.failClosed(failure, 'failed');
      throw failure;
    }
  }

  /**
   * Generic client request for future methods. Only valid after initialize; use initialize() for handshake.
   * IDs are strictly increasing integers starting from 1; they are connection-scoped correlation only.
   */
  async request<Result = unknown>(method: string, params?: unknown, options: { timeoutMs?: number } = {}): Promise<Result> {
    if (typeof method !== 'string' || method.length === 0) throw new CodexAppServerError('INVALID_PARAMS', 'method must be a non-empty string');
    if (method === 'initialize') throw new CodexAppServerError('ALREADY_INITIALIZED', 'use initialize() for the handshake');
    this.assertReady();
    return this.sendRequestInternal(method, params, options.timeoutMs ?? this.requestTimeoutMs) as Promise<Result>;
  }

  async threadStart(params: CodexThreadStartParams): Promise<CodexThreadStartResponse> {
    const result = await this.request<unknown>('thread/start', params);
    requireThreadResult('thread/start', result);
    return result as CodexThreadStartResponse;
  }

  async threadResume(params: CodexThreadResumeParams): Promise<CodexThreadResumeResponse> {
    const result = await this.request<unknown>('thread/resume', params);
    requireThreadResult('thread/resume', result);
    return result as CodexThreadResumeResponse;
  }

  async turnStart(params: CodexTurnStartParams): Promise<CodexTurnStartResponse> {
    const result = await this.request<unknown>('turn/start', params);
    requireTurnResult('turn/start', result);
    return result as CodexTurnStartResponse;
  }

  async turnSteer(params: CodexTurnSteerParams): Promise<CodexTurnSteerResponse> {
    const result = await this.request<unknown>('turn/steer', params);
    if (!isPlainObject(result) || typeof result.turnId !== 'string' || result.turnId.length === 0) {
      throw new CodexAppServerError('INVALID_RESPONSE', 'turn/steer result must contain turnId');
    }
    return result as CodexTurnSteerResponse;
  }

  /** Read-only helper: lists thread ids loaded in memory. */
  async threadLoadedList(params: CodexThreadLoadedListParams = {}): Promise<CodexThreadLoadedListResponse> {
    const result = await this.request<unknown>('thread/loaded/list', params);
    if (!isPlainObject(result) || !Array.isArray(result.data) || result.data.some((id) => typeof id !== 'string') || !(result.nextCursor === null || typeof result.nextCursor === 'string')) {
      throw new CodexAppServerError('INVALID_RESPONSE', 'thread/loaded/list returned an invalid result');
    }
    return result as CodexThreadLoadedListResponse;
  }

  /** Read-only helper: reads thread metadata/history without resuming the thread. */
  async threadRead(params: CodexThreadReadParams): Promise<CodexThreadReadResponse> {
    const result = await this.request<unknown>('thread/read', params);
    if (!isPlainObject(result) || !isPlainObject(result.thread)) throw new CodexAppServerError('INVALID_RESPONSE', 'thread/read returned an invalid result');
    return result as CodexThreadReadResponse;
  }

  async threadUnsubscribe(threadId: string): Promise<CodexThreadUnsubscribeResponse> {
    const result = await this.request<unknown>('thread/unsubscribe', { threadId });
    if (!isPlainObject(result) || typeof result.status !== 'string') throw new CodexAppServerError('INVALID_RESPONSE', 'thread/unsubscribe returned an invalid result');
    return result as CodexThreadUnsubscribeResponse;
  }

  /**
   * Respond to a command/file-change approval server request. Only accept / decline / cancel are
   * allowed; acceptForSession, execpolicy amendments and network policy amendments are refused
   * without writing anything or consuming the pending request.
   */
  async respondApproval(target: CodexApprovalRequestEvent | CodexJsonRpcId, decision: string): Promise<void> {
    this.assertReady();
    if (!isCodexSafeApprovalDecision(decision)) {
      throw new CodexAppServerError('FORBIDDEN_APPROVAL_DECISION', 'only accept, decline and cancel are allowed; session-wide and policy-expanding decisions are refused');
    }
    const expected = this.requirePendingServerRequest(target, 'approvalRequest');
    await this.sendServerResult(expected.entry, { decision });
  }

  /**
   * Respond to item/tool/requestUserInput. `answers` is the inner map { questionId: { answers: string[] } };
   * it is validated against the request's question ids before anything is written. Answers are never logged.
   */
  async respondUserInput(target: CodexUserInputRequestEvent | CodexJsonRpcId, answers: unknown): Promise<void> {
    this.assertReady();
    const expected = this.requirePendingServerRequest(target, 'userInputRequest');
    const event = expected.entry.event;
    if (event.type !== 'userInputRequest') throw new CodexAppServerError('SERVER_REQUEST_TYPE_MISMATCH', 'server request is not a user input request');
    const validated = validateCodexUserInputAnswers(answers, event.questions);
    await this.sendServerResult(expected.entry, { answers: validated });
  }

  /** Gracefully close the client and transport, rejecting all pending client requests. */
  async close(): Promise<void> {
    if (this.finalized) {
      if (this.transportClosePromise) await this.transportClosePromise;
      return;
    }
    if (this.closingPromise) return this.closingPromise;
    this.closingPromise = (async () => {
      this.stateValue = 'closing';
      this.rejectAllPending(new CodexAppServerError('CLOSED', 'Codex app-server client closed'));
      this.pendingServerRequests.clear();
      try { await this.transport.close(); } catch { /* closing is best effort; process tree cleanup is inside transport.close */ }
      this.finish('closed');
    })();
    return this.closingPromise;
  }

  // ----- internal: request lifecycle -----

  private assertReady(): void {
    if (this.stateValue === 'ready') return;
    if (this.stateValue === 'idle' || this.stateValue === 'initializing') {
      throw new CodexAppServerError('NOT_INITIALIZED', 'Codex app-server client is not initialized; call initialize() first');
    }
    throw new CodexAppServerError('CLOSED', 'Codex app-server client is closed');
  }

  private sendRequestInternal(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = this.nextRequestId++;
    const key = jsonRpcIdKey(id);
    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingClientRequest = { key, id, method, resolve, reject };
      this.pendingRequests.set(key, entry);
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pendingRequests.get(key) !== entry) return;
          this.pendingRequests.delete(key);
          reject(new CodexAppServerError('REQUEST_TIMEOUT', 'Codex app-server request timed out: ' + method, { requestId: id, method }));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      const message: Record<string, unknown> = { id, method };
      if (params !== undefined) message.params = params;
      let line: string;
      try { line = this.serializeMessage(message); }
      catch (error) {
        this.settlePendingError(entry, error instanceof CodexAppServerError ? error : new CodexAppServerError('INVALID_PARAMS', 'request params are not JSON serializable'));
        return;
      }
      void this.writeLine(line).catch((error: unknown) => {
        const failure = error instanceof CodexAppServerError ? error : new CodexAppServerError('WRITE_FAILED', 'failed to write request', { cause: error });
        if (this.pendingRequests.get(key) === entry) {
          this.settlePendingError(entry, new CodexAppServerError(failure.code, 'failed to send Codex app-server request: ' + method, { requestId: id, method, cause: failure }));
          this.failClosed(failure, 'failed');
        }
      });
    });
  }

  private settlePendingError(entry: PendingClientRequest, error: CodexAppServerError): void {
    if (this.pendingRequests.get(entry.key) !== entry) return;
    this.pendingRequests.delete(entry.key);
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject(error);
  }

  private rejectAllPending(error: CodexAppServerError): void {
    for (const [key, entry] of [...this.pendingRequests]) {
      this.pendingRequests.delete(key);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new CodexAppServerError(error.code, error.message, { requestId: entry.id, method: entry.method, rpcCode: error.rpcCode, data: error.data, cause: error.cause }));
    }
  }

  private serializeMessage(message: unknown): string {
    try {
      return JSON.stringify(message) + '\n';
    } catch (error) {
      throw new CodexAppServerError('INVALID_MESSAGE', 'message is not JSON serializable', { cause: error });
    }
  }

  private async writeLine(line: string): Promise<void> {
    if (this.finalized || this.stateValue === 'closed' || this.stateValue === 'failed' || this.stateValue === 'closing') {
      throw new CodexAppServerError('CLOSED', 'Codex app-server client is closed');
    }
    try {
      await this.transport.write(line);
    } catch (error) {
      if (error instanceof CodexAppServerError && error.code === 'TRANSPORT_CLOSED') throw error;
      throw new CodexAppServerError('WRITE_FAILED', 'failed to write to Codex app-server transport', { cause: error });
    }
  }

  // ----- internal: inbound dispatch -----

  private handleFramingError(error: CodexProtocolError): void {
    if (this.finalized) return;
    this.reportIssue({ kind: issueKindForCode(error.code), message: error.message, fatal: true });
    this.failClosed(error, 'failed');
  }

  private handleLine(line: string): void {
    if (this.stateValue === 'closing' || this.stateValue === 'closed' || this.stateValue === 'failed' || this.finalized) return;
    const parsed = parseCodexJsonRpcLine(line, { maxLineChars: this.maxLineChars });
    if (parsed.kind === 'empty') return;
    if (parsed.kind === 'error') {
      this.reportIssue({ kind: issueKindForCode(parsed.error.code), message: parsed.error.message, fatal: true });
      this.failClosed(parsed.error, 'failed');
      return;
    }
    const message = parsed.message;
    if ('method' in message) {
      if ('id' in message) {
        void this.handleServerRequest(message.id, message.method, message.params).catch(() => { /* handled inside */ });
      } else {
        this.handleNotification(message.method, message.params, message as unknown as Record<string, unknown>);
      }
      return;
    }
    this.handleResponse(message);
  }

  private handleResponse(response: CodexJsonRpcResponse): void {
    const key = jsonRpcIdKey(response.id);
    const entry = this.pendingRequests.get(key);
    if (!entry) {
      this.reportIssue({ kind: 'unknown_response_id', message: 'ignored a response for an unknown or already settled request id', fatal: false, requestId: response.id });
      return;
    }
    this.pendingRequests.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    if (response.error !== undefined) {
      entry.reject(new CodexAppServerError('RPC_ERROR', 'Codex app-server RPC error (' + response.error.code + '): ' + response.error.message, {
        requestId: response.id, method: entry.method, rpcCode: response.error.code, data: response.error.data,
      }));
      return;
    }
    entry.resolve(response.result);
  }

  private handleNotification(method: string, params: unknown, raw: Record<string, unknown>): void {
    if (this.stateValue !== 'ready') {
      this.reportIssue({ kind: 'notification_before_ready', message: 'ignored notification received before initialize completed', fatal: false, method });
      return;
    }
    if (method === 'item/started' || method === 'item/completed') this.cacheFileChangeItem(params);
    let event: CodexNormalizedEvent | null = null;
    try {
      event = normalizeCodexServerNotification(method, params);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'invalid notification params';
      this.reportIssue({ kind: 'invalid_params', message, fatal: false, method });
    }
    if (event?.type === 'serverRequestResolved') this.resolvePendingServerRequest(event.threadId, event.requestId);
    if (event?.type === 'turnCompleted') this.clearCachedTurn(event.threadId, event.turnId);
    const context: CodexNotificationContext = { method, params, raw };
    for (const listener of [...this.notificationListeners]) {
      try { listener(context); } catch { /* listener errors must not crash the client */ }
    }
    try { this.onNotificationOption?.(context); } catch { /* listener errors must not crash the client */ }
    if (event) this.emitEvent(event);
  }

  private resolvePendingServerRequest(threadId: string, requestId: CodexJsonRpcId): void {
    const key = jsonRpcIdKey(requestId);
    const entry = this.pendingServerRequests.get(key);
    if (!entry) return;
    if (entry.threadId !== undefined && entry.threadId !== threadId) return;
    this.pendingServerRequests.delete(key);
  }

  private async handleServerRequest(jsonRpcId: CodexJsonRpcId, method: string, params: unknown): Promise<void> {
    if (this.stateValue !== 'ready' || this.finalized) {
      this.reportIssue({ kind: 'server_request_before_ready', message: 'refused a server request received before or after the ready state', fatal: false, method, requestId: jsonRpcId });
      try {
        if (!this.finalized && this.stateValue === 'initializing') {
          await this.writeLine(this.serializeMessage({ id: jsonRpcId, error: { code: -32600, message: 'Not initialized' } }));
        }
      } catch { /* best effort refusal */ }
      return;
    }
    let event: CodexNormalizedEvent;
    let invalidParams: string | undefined;
    try {
      if (method === CODEX_COMMAND_APPROVAL_METHOD || method === CODEX_FILE_CHANGE_APPROVAL_METHOD) {
        const normalized = normalizeCodexApprovalRequest(method, params, jsonRpcId);
        if (normalized === null) throw new CodexAppServerError('INVALID_PARAMS', 'unrecognized approval method');
        event = normalized;
      } else if (method === CODEX_USER_INPUT_METHOD) {
        event = normalizeCodexUserInputRequest(params, jsonRpcId);
      } else {
        const reason = method === CODEX_PERMISSIONS_APPROVAL_METHOD || method === CODEX_ELICITATION_METHOD
          ? 'not_implemented_in_adapter' as const
          : 'unknown_method' as const;
        event = makeUnsupportedServerRequestEvent(method, jsonRpcId, params, reason);
      }
    } catch (error) {
      invalidParams = error instanceof Error ? error.message : 'invalid server request params';
      event = makeUnsupportedServerRequestEvent(method, jsonRpcId, params, 'invalid_params');
    }
    if (invalidParams !== undefined) {
      this.reportIssue({ kind: 'invalid_params', message: invalidParams, fatal: false, method, requestId: jsonRpcId });
      this.emitEvent(event);
      try {
        await this.writeLine(this.serializeMessage({ id: jsonRpcId, error: { code: -32602, message: 'Invalid params for ' + method } }));
      } catch (error) {
        this.handleServerWriteFailure(error);
      }
      return;
    }
    if (event.type === 'approvalRequest' && method === CODEX_FILE_CHANGE_APPROVAL_METHOD) {
      const cached = this.fileChangesByItem.get(itemCacheKey(event.threadId, event.turnId, event.itemId));
      if (cached && cached.length > 0) event.facts.fileChanges = cached.map((change) => ({ path: change.path, kind: change.kind, diff: change.diff }));
    }
    const entry: PendingServerRequest = {
      key: jsonRpcIdKey(jsonRpcId),
      jsonRpcId,
      method,
      event,
      ...(event.type === 'approvalRequest' || event.type === 'userInputRequest'
        ? { threadId: event.threadId, turnId: event.turnId, itemId: event.itemId }
        : event.type === 'unsupportedServerRequest'
          ? { ...(event.threadId !== undefined ? { threadId: event.threadId } : {}), ...(event.turnId !== undefined ? { turnId: event.turnId } : {}), ...(event.itemId !== undefined ? { itemId: event.itemId } : {}) }
          : {}),
    };
    this.pendingServerRequests.set(entry.key, entry);
    this.emitEvent(event);
    if (this.pendingServerRequests.get(entry.key) !== entry) return; // an event listener already answered synchronously
    const handler = this.serverRequestHandlers.get(method);
    if (!handler) {
      if (this.unhandledServerRequestPolicy === 'defer') return;
      await this.refuseServerRequest(entry);
      return;
    }
    let outcome: CodexServerRequestOutcome | void;
    try {
      const returned = handler({ method, jsonRpcId, params, event });
      outcome = isThenable(returned) ? await returned : (returned as CodexServerRequestOutcome | void);
    } catch {
      this.reportIssue({ kind: 'handler_error', message: 'server request handler failed', fatal: false, method, requestId: jsonRpcId });
      if (this.pendingServerRequests.get(entry.key) === entry && !this.finalized) await this.refuseServerRequest(entry);
      return;
    }
    if (this.pendingServerRequests.get(entry.key) !== entry || this.finalized || this.stateValue !== 'ready') return;
    if (outcome === undefined) { await this.refuseServerRequest(entry); return; }
    if (outcome.kind === 'handled') return;
    if (outcome.kind === 'error') {
      if (!Number.isFinite(outcome.code) || typeof outcome.message !== 'string') {
        this.reportIssue({ kind: 'invalid_handler_result', message: 'server request error outcome is malformed', fatal: false, method, requestId: jsonRpcId });
        await this.refuseServerRequest(entry);
        return;
      }
      await this.sendServerError(entry, outcome.code, outcome.message, outcome.data);
      return;
    }
    if (outcome.kind === 'result') {
      try {
        await this.handleHandlerResult(entry, outcome.result, method, jsonRpcId);
      } catch (error) {
        if (error instanceof CodexAppServerError && error.code === 'INVALID_HANDLER_RESULT') {
          this.reportIssue({ kind: 'invalid_handler_result', message: 'server request result is not JSON serializable; refusing safely', fatal: false, method, requestId: jsonRpcId });
          if (this.pendingServerRequests.get(entry.key) === entry && !this.finalized) await this.refuseServerRequest(entry);
        }
        // Write failures were already reported/failed-closed by sendServerResult/sendServerError.
      }
      return;
    }
    this.reportIssue({ kind: 'invalid_handler_result', message: 'server request handler returned an unknown outcome', fatal: false, method, requestId: jsonRpcId });
    await this.refuseServerRequest(entry);
  }

  private async handleHandlerResult(entry: PendingServerRequest, result: unknown, method: string, jsonRpcId: CodexJsonRpcId): Promise<void> {
    if (entry.event.type === 'approvalRequest') {
      const safe = isPlainObject(result) && Object.keys(result).length === 1 && isCodexSafeApprovalDecision(result.decision);
      if (!safe) {
        this.reportIssue({ kind: 'invalid_handler_result', message: 'approval handler result must be exactly one of accept/decline/cancel; refusing safely', fatal: false, method, requestId: jsonRpcId });
        await this.sendServerResult(entry, { decision: 'decline' });
        return;
      }
      await this.sendServerResult(entry, { decision: result.decision });
      return;
    }
    if (entry.event.type === 'userInputRequest') {
      const answers = isPlainObject(result) && Object.keys(result).length === 1 && Object.prototype.hasOwnProperty.call(result, 'answers') ? result.answers : undefined;
      let validated: CodexUserInputAnswers;
      try {
        validated = validateCodexUserInputAnswers(answers, entry.event.questions);
      } catch {
        this.reportIssue({ kind: 'invalid_handler_result', message: 'user input handler result must be an answers map matching requested question ids', fatal: false, method, requestId: jsonRpcId });
        await this.sendServerError(entry, -32602, 'Invalid user input answers');
        return;
      }
      await this.sendServerResult(entry, { answers: validated });
      return;
    }
    if (result === undefined) {
      this.reportIssue({ kind: 'invalid_handler_result', message: 'server request handler returned an undefined result', fatal: false, method, requestId: jsonRpcId });
      await this.sendServerError(entry, -32601, 'Codex server request result is undefined');
      return;
    }
    await this.sendServerResult(entry, result);
  }

  private async refuseServerRequest(entry: PendingServerRequest): Promise<void> {
    if (this.pendingServerRequests.get(entry.key) !== entry) return;
    if (entry.event.type === 'approvalRequest') {
      await this.sendServerResult(entry, { decision: 'decline' });
      return;
    }
    await this.sendServerError(entry, -32601, 'Codex server request is not handled by this client: ' + entry.method);
  }

  private async sendServerResult(entry: PendingServerRequest, result: unknown): Promise<void> {
    let line: string;
    try {
      line = this.serializeMessage({ id: entry.jsonRpcId, result });
    } catch (error) {
      throw new CodexAppServerError('INVALID_HANDLER_RESULT', 'server request result is not JSON serializable', { cause: error });
    }
    this.pendingServerRequests.delete(entry.key);
    try {
      await this.writeLine(line);
    } catch (error) {
      this.handleServerWriteFailure(error);
      throw error;
    }
  }

  private async sendServerError(entry: PendingServerRequest, code: number, message: string, data?: unknown): Promise<void> {
    let line: string;
    try {
      line = this.serializeMessage({ id: entry.jsonRpcId, error: { code, message, ...(data !== undefined ? { data } : {}) } });
    } catch (error) {
      throw new CodexAppServerError('INVALID_HANDLER_RESULT', 'server request error is not JSON serializable', { cause: error });
    }
    this.pendingServerRequests.delete(entry.key);
    try {
      await this.writeLine(line);
    } catch (error) {
      this.handleServerWriteFailure(error);
      throw error;
    }
  }

  private handleServerWriteFailure(error: unknown): void {
    const failure = error instanceof CodexAppServerError ? error : new CodexAppServerError('WRITE_FAILED', 'failed to write server request response', { cause: error });
    if (failure.code === 'CLOSED') return;
    this.reportIssue({ kind: 'write_failed', message: failure.message, fatal: true });
    if (!this.finalized) this.failClosed(failure, 'failed');
  }

  private requirePendingServerRequest(
    target: CodexApprovalRequestEvent | CodexUserInputRequestEvent | CodexJsonRpcId,
    expectedType: 'approvalRequest' | 'userInputRequest',
  ): { entry: PendingServerRequest } {
    let key: string;
    let targetEvent: CodexApprovalRequestEvent | CodexUserInputRequestEvent | undefined;
    if (typeof target === 'string' || typeof target === 'number') {
      key = jsonRpcIdKey(target);
    } else if (isPlainObject(target) && (target.type === 'approvalRequest' || target.type === 'userInputRequest')) {
      targetEvent = target as unknown as CodexApprovalRequestEvent | CodexUserInputRequestEvent;
      if (targetEvent.type !== expectedType) throw new CodexAppServerError('SERVER_REQUEST_TYPE_MISMATCH', 'server request type does not match this response method');
      if (!isJsonRpcId(targetEvent.jsonRpcId)) throw new CodexAppServerError('INVALID_PARAMS', 'server request event has no valid jsonRpcId');
      key = jsonRpcIdKey(targetEvent.jsonRpcId);
    } else {
      throw new CodexAppServerError('INVALID_PARAMS', 'target must be a normalized request event or a JSON-RPC id');
    }
    const entry = this.pendingServerRequests.get(key);
    if (!entry) throw new CodexAppServerError('SERVER_REQUEST_NOT_PENDING', 'server request is unknown, already answered, resolved or closed');
    if (entry.event.type !== expectedType) throw new CodexAppServerError('SERVER_REQUEST_TYPE_MISMATCH', 'server request type does not match this response method');
    if (targetEvent) {
      if (targetEvent.type !== expectedType || entry.event.type !== targetEvent.type) throw new CodexAppServerError('SERVER_REQUEST_TYPE_MISMATCH', 'server request type does not match this response method');
      if (entry.event.businessKey !== targetEvent.businessKey) throw new CodexAppServerError('SERVER_REQUEST_MISMATCH', 'server request event does not match the pending request');
    }
    return { entry };
  }

  // ----- internal: cached file-change facts from item events -----

  private cacheFileChangeItem(params: unknown): void {
    try {
      if (!isPlainObject(params) || !isPlainObject(params.item)) return;
      const item = params.item;
      if (item.type !== 'fileChange') return;
      if (typeof params.threadId !== 'string' || typeof params.turnId !== 'string' || typeof item.id !== 'string') return;
      const changes = projectCodexItemChangeFacts(item.changes);
      const key = itemCacheKey(params.threadId, params.turnId, item.id);
      this.fileChangesByItem.set(key, changes);
      while (this.fileChangesByItem.size > 256) {
        const oldest = this.fileChangesByItem.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.fileChangesByItem.delete(oldest);
      }
    } catch { /* observational cache only; malformed item events are ignored here */ }
  }

  private clearCachedTurn(threadId: string, turnId: string): void {
    const prefix = threadId + '\u0000' + turnId + '\u0000';
    for (const key of [...this.fileChangesByItem.keys()]) {
      if (key.startsWith(prefix)) this.fileChangesByItem.delete(key);
    }
  }

  // ----- internal: events, issues, termination -----

  private emitEvent(event: CodexNormalizedEvent): void {
    for (const listener of [...this.eventListeners]) {
      try { listener(event); } catch { /* listener errors must not crash the client */ }
    }
    try { this.onEventOption?.(event); } catch { /* listener errors must not crash the client */ }
  }

  private reportIssue(issue: CodexProtocolIssue): void {
    try { this.onProtocolIssueOption?.(issue); } catch { /* issue reporters must not crash the client */ }
  }

  private handleTransportClose(info: CodexTransportCloseInfo): void {
    if (this.finalized) return;
    const unexpected = this.stateValue !== 'closing';
    const error = info.error
      ? new CodexAppServerError('TRANSPORT_ERROR', 'Codex app-server transport error', { cause: info.error })
      : new CodexAppServerError('TRANSPORT_CLOSED', 'Codex app-server transport closed');
    if (unexpected) this.reportIssue({ kind: info.error ? 'transport_error' : 'transport_closed', message: error.message, fatal: true });
    this.rejectAllPending(error);
    this.pendingServerRequests.clear();
    this.finish(info.error ? 'failed' : 'closed', info.error ? error : undefined, info);
  }

  private failClosed(error: CodexAppServerError, finalState: 'failed' | 'closed'): void {
    if (this.finalized) return;
    this.stateValue = 'closing';
    this.rejectAllPending(error);
    this.pendingServerRequests.clear();
    this.transportClosePromise = Promise.resolve()
      .then(() => this.transport.close())
      .then(() => undefined)
      .catch(() => undefined);
    this.finish(finalState, error);
  }

  private finish(finalState: 'closed' | 'failed', error?: CodexAppServerError, transport?: CodexTransportCloseInfo): void {
    if (this.finalized) return;
    this.finalized = true;
    this.stateValue = finalState;
    const info: CodexClientCloseInfo = { state: finalState, ...(error ? { error } : {}), ...(transport ? { transport } : {}) };
    for (const listener of [...this.closeListeners]) {
      try { listener(info); } catch { /* close listeners must not crash the client */ }
    }
  }
}

function itemCacheKey(threadId: string, turnId: string, itemId: string): string {
  return threadId + '\u0000' + turnId + '\u0000' + itemId;
}

export interface CreateCodexAppServerClientOptions extends CodexStdioTransportOptions, CodexAppServerClientOptions {
  /** Inject a custom transport (fake JSONL transport or a pre-built stdio transport). */
  transport?: CodexTransport;
}

/**
 * Default factory: spawns `codex app-server --stdio` (unless a transport is injected) and returns
 * a client whose connection is not ready until initialize() completes. Caller owns close().
 */
export function createCodexAppServerClient(options: CreateCodexAppServerClientOptions = {}): CodexAppServerClient {
  const { transport: injected, ...rest } = options;
  const transport = injected ?? createCodexStdioTransport(rest);
  return new CodexAppServerClient(transport, rest);
}
