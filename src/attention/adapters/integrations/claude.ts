import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { AttentionRequest, RequestClass } from '../../core/types.js';
import type { DshQuestionAnswer, PendingQuestionItem, PendingQuestionOption } from '../approval-bridge.js';

export const HOZO_HOOK_EVENTS = ['Stop', 'SubagentStop', 'Notification', 'PermissionRequest', 'StopFailure', 'Interrupt'] as const;
/** Claude AskUserQuestion hooks are installed only with this matcher; never install them as broad PreToolUse interception. */
export const CLAUDE_QUESTION_HOOK_EVENTS = ['PreToolUse', 'PostToolUse'] as const;
export const CLAUDE_QUESTION_TOOL = 'AskUserQuestion';
export const CLAUDE_QUESTION_MATCHER = 'AskUserQuestion';
/** Default install set: the six observation/approval events plus the AskUserQuestion question hooks. */
export const CLAUDE_INSTALL_HOOK_EVENTS = [...HOZO_HOOK_EVENTS, ...CLAUDE_QUESTION_HOOK_EVENTS] as const;
export type ClaudeHookEvent = (typeof HOZO_HOOK_EVENTS)[number] | (typeof CLAUDE_QUESTION_HOOK_EVENTS)[number];

export interface ClaudeHookHandler {
  type?: string;
  url?: string;
  timeout?: number;
  headers?: Record<string, string>;
  [key: string]: unknown;
}

export interface ClaudeHookEntry {
  matcher?: string;
  hooks: ClaudeHookHandler[];
  [key: string]: unknown;
}

export interface ClaudeSettings {
  hooks?: Record<string, ClaudeHookEntry[]>;
  [key: string]: unknown;
}

export function claudeSettingsPath(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  return dir ? join(dir, 'settings.json') : join(homedir(), '.claude', 'settings.json');
}

function readSettings(path: string): ClaudeSettings {
  if (!existsSync(path)) return {};
  const data = JSON.parse(readFileSync(path, 'utf8')) as ClaudeSettings;
  return data && typeof data === 'object' ? data : {};
}

function isHozoHandler(handler: ClaudeHookHandler): boolean {
  return typeof handler.url === 'string' && handler.url.includes('/hook/claude');
}

function isHozoHttpHandler(handler: unknown): boolean {
  if (!handler || typeof handler !== 'object') return false;
  const h = handler as ClaudeHookHandler;
  return h.type === 'http' && typeof h.url === 'string' && h.url.includes('/hook/claude');
}

function isQuestionHookEvent(event: string): boolean {
  return (CLAUDE_QUESTION_HOOK_EVENTS as readonly string[]).includes(event);
}

function isHookEntry(value: unknown): value is ClaudeHookEntry {
  return !!value && typeof value === 'object' && Array.isArray((value as ClaudeHookEntry).hooks);
}

/** Capability-specific Hozo hook state: only real http handlers on supported events count. */
export interface ClaudeHookProbe {
  /** At least one of the six observation events (HOZO_HOOK_EVENTS) has a Hozo http handler. */
  observe: boolean;
  /** The PermissionRequest event has a Hozo http handler (approval hook-response). */
  approval: boolean;
  /** Both PreToolUse and PostToolUse have a Hozo http handler in an AskUserQuestion-only matcher entry. */
  question: boolean;
}

/** Read-only setup probe; never throws, never returns paths/tokens/settings content. */
export function claudeHookCapabilities(settingsPath: string = claudeSettingsPath()): ClaudeHookProbe {
  const none: ClaudeHookProbe = { observe: false, approval: false, question: false };
  try {
    if (!existsSync(settingsPath)) return none;
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as ClaudeSettings;
    if (!settings || typeof settings !== 'object') return none;
    const hooks = settings.hooks;
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return none;
    const observeEvents = new Set<string>(HOZO_HOOK_EVENTS);
    const questionEvents = new Set<string>(CLAUDE_QUESTION_HOOK_EVENTS);
    let observe = false;
    let approval = false;
    let preToolUseQuestion = false;
    let postToolUseQuestion = false;
    for (const [event, list] of Object.entries(hooks)) {
      if ((!observeEvents.has(event) && !questionEvents.has(event)) || !Array.isArray(list)) continue;
      for (const rawEntry of list) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const entry = rawEntry as ClaudeHookEntry;
        const handlers = entry.hooks;
        if (!Array.isArray(handlers)) continue;
        const questionMatcher = entry.matcher === CLAUDE_QUESTION_MATCHER;
        for (const handler of handlers) {
          if (!isHozoHttpHandler(handler)) continue;
          if (observeEvents.has(event)) observe = true;
          if (event === 'PermissionRequest') approval = true;
          if (questionEvents.has(event) && questionMatcher) {
            if (event === 'PreToolUse') preToolUseQuestion = true;
            else if (event === 'PostToolUse') postToolUseQuestion = true;
          }
        }
      }
    }
    return { observe, approval, question: preToolUseQuestion && postToolUseQuestion };
  } catch {
    return none;
  }
}

/** Back-compat general probe: any supported observation event has a Hozo http hook. */
export function claudeHooksInstalled(settingsPath: string = claudeSettingsPath()): boolean {
  return claudeHookCapabilities(settingsPath).observe;
}

/** Approval-specific probe: PermissionRequest must have a Hozo http hook. */
export function claudeApprovalHooksInstalled(settingsPath: string = claudeSettingsPath()): boolean {
  return claudeHookCapabilities(settingsPath).approval;
}

/** Question-specific probe: both PreToolUse and PostToolUse need AskUserQuestion-matched Hozo http hooks. */
export function claudeQuestionHooksInstalled(settingsPath: string = claudeSettingsPath()): boolean {
  return claudeHookCapabilities(settingsPath).question;
}

export interface InstallResult {
  changed: boolean;
  backup?: string;
  diff: string[];
  settings: ClaudeSettings;
}

export function installClaudeHooks(opts: {
  settingsPath?: string;
  url: string;
  token: string;
  events?: readonly string[];
  confirm: boolean;
  dryRun?: boolean;
}): InstallResult {
  if (!opts.confirm && !opts.dryRun) throw new Error('confirmation required; rerun with --yes');
  if (!opts.url.includes('/hook/claude')) throw new Error('hook url must end with /hook/claude');
  const path = opts.settingsPath ?? claudeSettingsPath();
  const settings = readSettings(path);
  const hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  const events = opts.events ?? CLAUDE_INSTALL_HOOK_EVENTS;
  const diff: string[] = [];
  for (const event of events) {
    // Real Claude Code 2.1.283 HTTP PermissionRequest/PreToolUse hook tests waited for the user decision.
    // The 10s hard kill is for command hooks, not HTTP; blocking events need enough room for a user decision.
    const timeout = event === 'PermissionRequest' || event === 'PreToolUse' ? 600 : 10;
    const handler: ClaudeHookHandler = { type: 'http', url: opts.url, timeout, headers: { Authorization: 'Bearer ' + opts.token } };
    const list: ClaudeHookEntry[] = Array.isArray(hooks[event]) ? [...hooks[event]] : [];
    if (isQuestionHookEvent(event)) {
      const matcher = CLAUDE_QUESTION_MATCHER;
      let migrated = false;
      // Legacy or hand-edited configs may carry a Hozo handler under an empty/broad/other matcher. Remove ALL
      // such Hozo handlers (even when a correct AskUserQuestion entry already exists) so PreToolUse/PostToolUse
      // never intercept every tool; unrelated user handlers stay untouched.
      let targetIndex = list.findIndex(e => isHookEntry(e) && e.matcher === matcher && e.hooks.some(isHozoHandler));
      if (targetIndex < 0) targetIndex = list.findIndex(e => isHookEntry(e) && e.matcher === matcher);
      for (let i = list.length - 1; i >= 0; i--) {
        const e = list[i];
        if (!isHookEntry(e) || e.matcher === matcher || !e.hooks.some(isHozoHandler)) continue;
        const filtered = e.hooks.filter(h => !isHozoHandler(h));
        if (filtered.length > 0) {
          // The entry is kept in place (only its handler list changes): indices do not shift.
          list[i] = { ...e, hooks: filtered };
        } else {
          list.splice(i, 1);
          if (i < targetIndex) targetIndex--;
        }
        migrated = true;
      }
      if (targetIndex < 0) targetIndex = list.findIndex(e => isHookEntry(e) && e.matcher === matcher);
      if (targetIndex >= 0) {
        const entry = list[targetIndex];
        const handlers = entry.hooks;
        const firstHozo = handlers.findIndex(isHozoHandler);
        if (firstHozo >= 0) {
          const filtered = handlers.filter(h => !isHozoHandler(h));
          filtered.splice(Math.min(firstHozo, filtered.length), 0, handler);
          list[targetIndex] = { ...entry, matcher, hooks: filtered };
        } else {
          list[targetIndex] = { ...entry, matcher, hooks: [...handlers, handler] };
        }
        diff.push((migrated || firstHozo >= 0 ? 'update ' : 'add ') + event);
      } else {
        list.push({ matcher, hooks: [handler] });
        diff.push((migrated ? 'update ' : 'add ') + event);
      }
      hooks[event] = list;
      continue;
    }
    const targetIndex = list.findIndex(e => isHookEntry(e) && e.hooks.some(isHozoHandler));
    if (targetIndex >= 0) {
      const entry = list[targetIndex];
      const handlers = entry.hooks;
      const firstHozo = handlers.findIndex(isHozoHandler);
      const filtered = handlers.filter(h => !isHozoHandler(h));
      filtered.splice(Math.min(firstHozo, filtered.length), 0, handler);
      list[targetIndex] = { ...entry, hooks: filtered };
      diff.push('update ' + event);
    } else {
      list.push({ matcher: '', hooks: [handler] });
      diff.push('add ' + event);
    }
    hooks[event] = list;
  }
  settings.hooks = hooks;

  const changed = diff.length > 0;
  if (opts.dryRun || !changed) return { changed, settings, diff };

  let backup: string | undefined;
  if (existsSync(path)) {
    backup = path + '.hozo-backup-' + Date.now();
    copyFileSync(path, backup);
  } else {
    mkdirSync(dirname(path), { recursive: true });
  }
  writeFileSync(path, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return { changed, backup, diff, settings };
}

export interface UninstallResult {
  changed: boolean;
  removed: number;
  settings: ClaudeSettings;
}

export function uninstallClaudeHooks(opts: { settingsPath?: string; confirm: boolean }): UninstallResult {
  if (!opts.confirm) throw new Error('confirmation required; rerun with --yes');
  const path = opts.settingsPath ?? claudeSettingsPath();
  const settings = readSettings(path);
  const hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  let removed = 0;

  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) continue;
    const kept: ClaudeHookEntry[] = [];
    for (const entry of list) {
      if (!isHookEntry(entry)) continue;
      const filtered = entry.hooks.filter(h => {
        const hozo = isHozoHandler(h);
        if (hozo) removed++;
        return !hozo;
      });
      if (filtered.length > 0) kept.push({ ...entry, hooks: filtered });
    }
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }

  const changed = removed > 0;
  settings.hooks = hooks;
  if (changed) {
    if (existsSync(path)) copyFileSync(path, path + '.hozo-backup-' + Date.now());
    else mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  }
  return { changed, removed, settings };
}

function hash(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value)).digest('hex').slice(0, 12);
}

/** Claude AskUserQuestion PreToolUse questions → sanitized visible projection (unknown fields/answers/annotations dropped). */
export function sanitizeClaudeQuestions(raw: unknown): PendingQuestionItem[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questionTexts = new Set<string>();
  const questions: PendingQuestionItem[] = [];
  for (const value of raw) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const q = value as Record<string, unknown>;
    // Claude's answers map is keyed by the question text: duplicate text cannot be answered unambiguously.
    if (typeof q.question !== 'string' || q.question.trim() === '') return null;
    if (questionTexts.has(q.question)) return null;
    questionTexts.add(q.question);
    if (q.header !== undefined && typeof q.header !== 'string') return null;
    if (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean') return null;
    if (!Array.isArray(q.options) || q.options.length === 0) return null;
    const labels = new Set<string>();
    const options: PendingQuestionOption[] = [];
    for (const rawOption of q.options) {
      if (!rawOption || typeof rawOption !== 'object' || Array.isArray(rawOption)) return null;
      const option = rawOption as Record<string, unknown>;
      if (typeof option.label !== 'string' || option.label === '') return null;
      if (labels.has(option.label)) return null;
      labels.add(option.label);
      if (option.description !== undefined && typeof option.description !== 'string') return null;
      options.push({ label: option.label, ...(typeof option.description === 'string' ? { description: option.description } : {}) });
    }
    questions.push({
      id: 'q' + (questions.length + 1),
      question: q.question,
      ...(typeof q.header === 'string' && q.header.length > 0 ? { header: q.header } : {}),
      ...(q.multiSelect === true ? { multiSelect: true } : {}),
      options,
    });
  }
  return questions;
}

/** Full visible Claude question text (header/question/options/multiSelect), built only from sanitized questions. */
function claudeQuestionVisibleText(questions: PendingQuestionItem[]): string {
  const lines: string[] = ['Claude 提问：'];
  questions.forEach((q, i) => {
    const header = q.header ? '[' + q.header + '] ' : '';
    lines.push((i + 1) + '. ' + header + q.question);
    if (q.options?.length) {
      lines.push('   选项: ' + q.options.map(o => o.label + (o.description ? ' — ' + o.description : '')).join(' | '));
    }
    if (q.multiSelect) lines.push('   multiSelect=true');
  });
  return lines.join('\n');
}

function buildClaudeQuestionRequest(payload: Record<string, unknown>): AttentionRequest | null {
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : '';
  const toolUseId = typeof payload.tool_use_id === 'string' ? payload.tool_use_id : '';
  if (sessionId.trim() === '' || toolUseId.trim() === '') return null;
  const toolInput = payload.tool_input;
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return null;
  const questions = sanitizeClaudeQuestions((toolInput as Record<string, unknown>).questions);
  if (!questions) return null;
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  const promptId = typeof payload.prompt_id === 'string' ? payload.prompt_id : '';
  const first = questions[0].question;
  const summaryBase = 'Claude 提问：' + first + (questions.length > 1 ? '（共 ' + questions.length + ' 题）' : '');
  const summary = summaryBase.slice(0, 400);
  const hasMoreThanSummary = questions.length > 1
    || questions.some(q => q.header || q.multiSelect || (q.options?.length ?? 0) > 0)
    || summaryBase.length > 400;
  const id = 'claude-question:' + sessionId + ':' + toolUseId;
  return {
    id,
    source: 'claude',
    summary,
    ...(hasMoreThanSummary ? { evidenceText: claudeQuestionVisibleText(questions) } : {}),
    class: 'decide',
    priority: 2,
    kind: 'decision',
    receivedAt: new Date().toISOString(),
    evidenceRefs: [id],
    provenance: 'agent_request',
    noMerge: true,
    sourceRef: {
      hookEventName: 'PreToolUse',
      sessionId,
      cwd,
      promptId,
      toolName: CLAUDE_QUESTION_TOOL,
      toolUseId,
      questions,
    },
  };
}

/**
 * Convert a validated Hozo answer batch into Claude's answers map keyed by the original question text.
 * Single-select: custom text overrides the chosen option; otherwise the chosen label. Multi-select:
 * selected labels joined with ', ' (plus custom text if supplied). Returns null if any answer is missing/empty.
 */
export function claudeQuestionAnswers(questions: readonly PendingQuestionItem[], answers: readonly DshQuestionAnswer[]): Record<string, string> | null {
  const byId = new Map<string, DshQuestionAnswer>();
  for (const answer of answers) {
    if (!answer || typeof answer.id !== 'string' || byId.has(answer.id)) return null;
    byId.set(answer.id, answer);
  }
  if (byId.size !== questions.length) return null;
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const question of questions) {
    const answer = byId.get(question.id);
    if (!answer) return null;
    const selected = Array.isArray(answer.selected) ? answer.selected : [];
    const custom = typeof answer.custom === 'string' ? answer.custom.trim() : '';
    let value: string;
    if (question.multiSelect === true) {
      const parts = [...selected];
      if (custom) parts.push(custom);
      value = parts.join(', ');
    } else {
      value = custom || selected[0] || '';
    }
    if (!value) return null;
    if (Object.prototype.hasOwnProperty.call(out, question.question)) return null;
    out[question.question] = value;
  }
  return out;
}

export function normalizeClaudeHook(payload: Record<string, unknown>): AttentionRequest | null {
  const event = String(payload.hook_event_name ?? '');
  const tool = typeof payload.tool_name === 'string' ? payload.tool_name : '';
  if (event === 'PreToolUse') {
    // Only AskUserQuestion is a question request; no other PreToolUse tool is ever intercepted by Hozo.
    if (tool !== CLAUDE_QUESTION_TOOL) return null;
    return buildClaudeQuestionRequest(payload);
  }
  // PostToolUse only updates matching evidence for an in-process submitted answer; never a new request.
  if (event === 'PostToolUse') return null;
  if (!(HOZO_HOOK_EVENTS as readonly string[]).includes(event)) return null;
  // AskUserQuestion after a PreToolUse decline/timeout belongs to Claude's native permission flow, never an approval card.
  if (event === 'PermissionRequest' && tool === CLAUDE_QUESTION_TOOL) return null;
  const sessionId = String(payload.session_id ?? 'unknown');
  const last = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  const promptId = typeof payload.prompt_id === 'string' ? payload.prompt_id : '';

  let fullText = '';
  let cls: RequestClass = 'signal';
  let priority = 1;
  let kind: 'decision' | 'task' | 'status' | 'error' = 'task';

  if (event === 'Stop' || event === 'SubagentStop') {
    fullText = last || 'Claude 回合完成';
    cls = 'outcome';
    kind = 'status';
  } else if (event === 'PermissionRequest') {
    // SECURITY/PRIVACY BOUNDARY: PermissionRequest carries raw tool_input; only the tool name is a
    // visible preview. Never copy tool_input (or a truncated payload tail) into evidenceText.
    fullText = 'Claude 请求批准：' + tool;
    cls = 'decide';
    kind = 'decision';
    priority = 2;
  } else if (event === 'Notification') {
    fullText = String(payload.message ?? payload.notification_type ?? 'Claude 通知');
    cls = 'signal';
    kind = 'task';
  } else {
    fullText = last || (event === 'StopFailure' ? 'Claude 回合失败' : 'Claude 回合中断');
    cls = 'signal';
    kind = 'error';
    priority = 2;
  }

  return {
    // PermissionRequest has no unique tool-use id in the Claude payload; same tool_input can be a new request. Use a per-call suffix, never payload hash alone.
    id: 'claude-hook:' + sessionId + ':' + event + ':' + hash(payload) + (event === 'PermissionRequest' ? ':' + randomUUID() : ''),
    source: 'claude',
    // summary is a short display preview; complete source text (last_assistant_message / Notification
    // message) is preserved for A_hozo whenever the preview would truncate it. PermissionRequest never
    // gets evidenceText because its source payload contains raw tool_input.
    summary: fullText.slice(0, 400),
    ...(event !== 'PermissionRequest' && fullText.length > 400 ? { evidenceText: fullText } : {}),
    class: cls,
    priority,
    kind,
    receivedAt: new Date().toISOString(),
    evidenceRefs: ['claude-hook:' + sessionId + ':' + event],
    // Stop/SubagentStop are the agent's completed output, same as DSH turn_end; not a source request.
    provenance: event === 'Stop' || event === 'SubagentStop' ? 'agent_output' : 'agent_request',
    // R16: every accepted hook keeps the session identity (Stop's sessionId/cwd/promptId are needed for
    // the Claude CLI reply path). PermissionRequest keeps its stable tool fields for the approval action.
    ...(event === 'PermissionRequest' ? { noMerge: true } : {}),
    sourceRef: {
      hookEventName: event,
      sessionId,
      cwd,
      promptId,
      ...(event === 'PermissionRequest' ? { toolName: tool, payloadHash: hash(payload) } : {}),
    },
  };
}
