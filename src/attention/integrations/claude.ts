import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { AttentionRequest, RequestClass } from '../core/types.js';

export const HOZO_HOOK_EVENTS = ['Stop', 'SubagentStop', 'Notification', 'PermissionRequest', 'StopFailure', 'Interrupt'] as const;
export type ClaudeHookEvent = (typeof HOZO_HOOK_EVENTS)[number];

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
  const events = opts.events ?? HOZO_HOOK_EVENTS;
  const diff: string[] = [];
  for (const event of events) {
    // Real Claude Code 2.1.283 HTTP PermissionRequest hook test waited 15s and accepted the decision.
    // The 10s hard kill is for command hooks, not HTTP; PermissionRequest needs enough room for a user decision.
    const timeout = event === 'PermissionRequest' ? 600 : 10;
    const handler: ClaudeHookHandler = { type: 'http', url: opts.url, timeout, headers: { Authorization: 'Bearer ' + opts.token } };
    const list = Array.isArray(hooks[event]) ? hooks[event] : [];
    let entry = list.find(e => Array.isArray(e.hooks) && e.hooks.some(isHozoHandler));
    if (entry) {
      const idx = entry.hooks.findIndex(isHozoHandler);
      entry.hooks[idx] = handler;
      diff.push('update ' + event);
    } else {
      entry = { matcher: '', hooks: [handler] };
      list.push(entry);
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
      const handlers = Array.isArray(entry.hooks) ? entry.hooks : [];
      const filtered = handlers.filter(h => {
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

export function normalizeClaudeHook(payload: Record<string, unknown>): AttentionRequest | null {
  const event = String(payload.hook_event_name ?? '');
  if (!(HOZO_HOOK_EVENTS as readonly string[]).includes(event)) return null;
  const sessionId = String(payload.session_id ?? 'unknown');
  const last = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
  const tool = typeof payload.tool_name === 'string' ? payload.tool_name : '';
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  const promptId = typeof payload.prompt_id === 'string' ? payload.prompt_id : '';

  let summary = '';
  let cls: RequestClass = 'signal';
  let priority = 1;
  let kind: 'decision' | 'task' | 'status' | 'error' = 'task';

  if (event === 'Stop' || event === 'SubagentStop') {
    summary = last || 'Claude 回合完成';
    cls = 'outcome';
    kind = 'status';
  } else if (event === 'PermissionRequest') {
    summary = 'Claude 请求批准：' + tool;
    cls = 'decide';
    kind = 'decision';
    priority = 2;
  } else if (event === 'Notification') {
    summary = String(payload.message ?? payload.notification_type ?? 'Claude 通知');
    cls = 'signal';
    kind = 'task';
  } else {
    summary = last || (event === 'StopFailure' ? 'Claude 回合失败' : 'Claude 回合中断');
    cls = 'signal';
    kind = 'error';
    priority = 2;
  }

  return {
    // PermissionRequest has no unique tool-use id in the Claude payload; same tool_input can be a new request. Use a per-call suffix, never payload hash alone.
    id: 'claude-hook:' + sessionId + ':' + event + ':' + hash(payload) + (event === 'PermissionRequest' ? ':' + randomUUID() : ''),
    source: 'claude',
    summary: summary.slice(0, 400),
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
