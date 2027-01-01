import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { AttentionRequest, RequestClass } from '../../core/types.js';
import type { PendingQuestionItem, PendingQuestionOption } from '../approval-bridge.js';

/** R14: bearer-protected reply endpoints in hook.json derived from the hook server URL. */
export function dshReplyHookUrls(hookUrl: string): { dsh_reply_next_url: string; dsh_reply_ack_url: string } {
  return {
    dsh_reply_next_url: hookUrl.replace('/hook/claude', '/hook/dsh/replies/next'),
    dsh_reply_ack_url: hookUrl.replace('/hook/claude', '/hook/dsh/replies/ack'),
  };
}

export function dshHome(): string {
  const override = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  return override ? override : join(homedir(), '.dsh');
}

export function dshPluginTarget(home = dshHome()): string {
  return join(home, 'plugins', 'dsh-hozo-attention');
}

export interface InstallDshResult {
  target: string;
  command: string;
  backup?: string;
  config?: string;
}

export function installDshPlugin(opts: { confirm: boolean; home?: string; sourceDir?: string }): InstallDshResult {
  if (!opts.confirm) throw new Error('confirmation required; rerun with --yes');
  const home = opts.home ?? dshHome();
  const target = dshPluginTarget(home);
  const source = opts.sourceDir ?? join(process.cwd(), 'integrations', 'dsh-plugin');
  if (!existsSync(join(source, 'package.json'))) throw new Error('plugin source not found: ' + source);
  mkdirSync(join(home, 'plugins'), { recursive: true });
  let backup: string | undefined;
  if (existsSync(target)) {
    backup = target + '.bak-' + Date.now();
    cpSync(target, backup, { recursive: true });
  }
  cpSync(source, target, { recursive: true, force: true });
  const configPath = join(home, 'hozo-attention.json');
  if (!existsSync(configPath)) {
    mkdirSync(home, { recursive: true });
    writeFileSync(configPath, JSON.stringify({ excludeCwd: [], excludeSessionIds: [] }, null, 2) + '\n', 'utf8');
  }
  return { target, command: 'dsh plugin --profile <profile> add ' + target, backup, config: configPath };
}

export function uninstallDshPlugin(opts: { confirm: boolean; home?: string }): { target: string; removed: boolean } {
  if (!opts.confirm) throw new Error('confirmation required; rerun with --yes');
  const target = dshPluginTarget(opts.home ?? dshHome());
  if (!existsSync(target)) return { target, removed: false };
  rmSync(target, { recursive: true, force: true });
  return { target, removed: true };
}

export function dshPluginInstalled(home = dshHome()): boolean {
  return existsSync(join(dshPluginTarget(home), 'package.json'));
}

/** Per-capability write/reply opt-ins from the plugin settings file; strict true, missing/malformed => false. */
export interface DshPluginOptIns {
  approvals: boolean;
  questions: boolean;
  replies: boolean;
}

/** Read-only probe of <dshHome>/hozo-attention.json (same path installDshPlugin writes); never throws or returns paths/content. */
export function dshPluginOptIns(home = dshHome()): DshPluginOptIns {
  const none: DshPluginOptIns = { approvals: false, questions: false, replies: false };
  try {
    const path = join(home, 'hozo-attention.json');
    if (!existsSync(path)) return none;
    const cfg = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return none;
    return {
      approvals: cfg.approvals === true,
      questions: cfg.questions === true,
      replies: cfg.replies === true,
    };
  } catch {
    return none;
  }
}

export function dshRegisteredProfiles(home = dshHome()): string[] {
  const dir = join(home, 'profiles');
  if (!existsSync(dir)) return [];
  const registered: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const pkg = JSON.parse(readFileSync(join(dir, entry.name, 'package.json'), 'utf8')) as Record<string, any>;
      const deps = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
      const bundles = pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
      if (deps['dsh-hozo-attention'] || bundles.includes('dsh-hozo-attention')) registered.push(entry.name);
    } catch {}
  }
  return registered;
}

function hash(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value)).digest('hex').slice(0, 12);
}

function reasonKind(value: unknown): string {
  if (value && typeof value === 'object' && typeof (value as Record<string, unknown>).kind === 'string') {
    return String((value as Record<string, unknown>).kind);
  }
  return String(value ?? '');
}

export function normalizeDshEvent(payload: Record<string, unknown>): AttentionRequest | null {
  const kind = String(payload.kind ?? '');
  const sessionId = String(payload.session_id ?? 'unknown');
  const turn = typeof payload.turn === 'number' ? payload.turn : undefined;
  const text = typeof payload.text === 'string' ? payload.text : '';
  const evidence = ['dsh:' + sessionId + (turn !== undefined ? ':' + turn : '')];

  if (kind === 'turn_end') {
    const reason = reasonKind(payload.reason);
    let cls: RequestClass = 'outcome';
    let priority = 1;
    let eventKind: 'decision' | 'task' | 'status' | 'error' = 'status';
    if (reason === 'blocked') {
      cls = 'decide';
      priority = 2;
      eventKind = 'decision';
    } else if (['aborted', 'error', 'interrupted', 'max-tokens'].includes(reason)) {
      cls = 'signal';
      priority = 2;
      eventKind = 'error';
    }
    return {
      id: 'dsh:' + sessionId + ':turn_end:' + (turn ?? hash(payload)),
      source: 'dsh',
      summary: (text || ('DSH 回合结束：' + (reason || 'unknown'))).slice(0, 400),
      // The 400-char summary is a display preview only. Preserve the complete last assistant text for
      // A_hozo whenever the preview would truncate it (short texts are not duplicated).
      ...(text.length > 400 ? { evidenceText: text } : {}),
      class: cls,
      priority,
      kind: eventKind,
      receivedAt: new Date().toISOString(),
      evidenceRefs: evidence,
      provenance: 'agent_output',
      // Structured identity for DSH burst coalescing (merge.ts findDshBurst also parses the id so
      // older ledger records without this ref still work).
      sourceRef: { sessionId, ...(turn !== undefined ? { turn } : {}), ...(reason ? { reasonKind: reason } : {}) },
    };
  }

  if (kind === 'tool_call') {
    const tool = String(payload.tool ?? 'unknown');
    const args = typeof payload.arguments === 'string' ? payload.arguments : JSON.stringify(payload.arguments ?? {});
    return {
      id: 'dsh:' + sessionId + ':tool:' + hash(payload),
      source: 'dsh',
      // SECURITY/PRIVACY BOUNDARY: raw tool arguments are never copied into evidenceText (or sourceRef).
      // They stay a bounded 400-char preview inside the summary only; this is deliberate and not evidence
      // truncation to be lifted by the context-engineering path.
      summary: ('DSH 请求批准：' + tool + ' ' + args).slice(0, 400),
      class: 'decide',
      priority: 2,
      kind: 'decision',
      receivedAt: new Date().toISOString(),
      evidenceRefs: evidence,
      provenance: 'agent_request',
      sourceRef: { sessionId },
    };
  }

  return null;
}

/** DSH `approval/request` answerer payload → a first-class attention request. */
export interface DshApprovalPayload {
  kind: 'approval_request';
  request_id: string;
  session_id?: string;
  cwd?: string;
  agent_id?: string;
  tool_name: string;
  call_id?: string;
  reason?: string;
  timeout_ms?: number;
}

export function normalizeDshApproval(payload: Record<string, unknown>): AttentionRequest | null {
  if (payload.kind !== 'approval_request') return null;
  const approvalId = typeof payload.request_id === 'string' ? payload.request_id.trim() : '';
  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name.trim() : '';
  if (!approvalId || !toolName) return null;
  const sessionId = typeof payload.session_id === 'string' && payload.session_id ? payload.session_id : 'unknown';
  const reason = typeof payload.reason === 'string' ? payload.reason.trim() : '';
  const callId = typeof payload.call_id === 'string' && payload.call_id ? payload.call_id : undefined;
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
  const agentId = typeof payload.agent_id === 'string' ? payload.agent_id : undefined;
  const timeoutMs = typeof payload.timeout_ms === 'number' && Number.isFinite(payload.timeout_ms) && payload.timeout_ms > 0 ? Math.min(payload.timeout_ms, 60 * 60_000) : 5 * 60_000;
  // The DSH protocol timeout is a transport lease, not the human's attention deadline.
  // Hozo's windows / quiet hours / priority floors decide whether it deserves Now.
  const responseDeadline = new Date(Date.now() + timeoutMs).toISOString();
  // Visible approval explanation only (tool name + human-readable reason). Raw tool input/arguments are
  // never part of this payload and must not be copied into evidenceText.
  const visible = 'DSH 请求批准：' + toolName + (reason ? ' — ' + reason : '');
  return {
    id: 'dsh:approval:' + approvalId,
    source: 'dsh',
    summary: visible.slice(0, 400),
    ...(visible.length > 400 ? { evidenceText: visible } : {}),
    class: 'decide',
    priority: 2,
    kind: 'decision',
    receivedAt: new Date().toISOString(),
    evidenceRefs: ['dsh:' + sessionId + ':approval:' + approvalId],
    provenance: 'agent_request',
    noMerge: true,
    sourceRef: { approvalRequestId: approvalId, sessionId, cwd, agentId, callId, toolName, responseDeadline, ...(payload.m10_feedback === true ? { m10Feedback: true } : {}) },
  };
}

/** DSH blocking `user-questions/request` payload → sanitized questions. */
export function sanitizeDshQuestions(raw: unknown): PendingQuestionItem[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const ids = new Set<string>();
  const questions: PendingQuestionItem[] = [];
  for (const value of raw) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const q = value as Record<string, unknown>;
    if (typeof q.id !== 'string' || q.id.trim() === '') return null;
    if (typeof q.question !== 'string' || q.question.trim() === '') return null;
    if (ids.has(q.id)) return null;
    ids.add(q.id);
    // approval / plan-review intents keep their native DSH presentation; never claim them here.
    const intent = q.intent;
    if (intent && typeof intent === 'object' && !Array.isArray(intent)) {
      const kind = (intent as Record<string, unknown>).kind;
      if (kind === 'approval' || kind === 'plan-review') return null;
    }
    if (q.header !== undefined && typeof q.header !== 'string') return null;
    if (q.detail !== undefined && typeof q.detail !== 'string') return null;
    let options: PendingQuestionOption[] | undefined;
    if (q.options !== undefined) {
      if (!Array.isArray(q.options)) return null;
      const labels = new Set<string>();
      options = [];
      for (const rawOption of q.options) {
        if (!rawOption || typeof rawOption !== 'object' || Array.isArray(rawOption)) return null;
        const option = rawOption as Record<string, unknown>;
        if (typeof option.label !== 'string' || option.label === '') return null;
        if (labels.has(option.label)) return null;
        labels.add(option.label);
        if (option.description !== undefined && typeof option.description !== 'string') return null;
        options.push({
          label: option.label,
          ...(typeof option.description === 'string' ? { description: option.description } : {}),
        });
      }
      if (options.length === 0) options = undefined;
    }
    const multiSelect = q.multiSelect === true || q.multi_select === true;
    questions.push({
      id: q.id,
      question: q.question,
      ...(typeof q.header === 'string' && q.header.length > 0 ? { header: q.header } : {}),
      ...(typeof q.detail === 'string' && q.detail.length > 0 ? { detail: q.detail } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
    });
  }
  return questions;
}

/** Full visible question text (header/question/detail/options), built only from already-sanitized questions. */
function questionVisibleText(questions: PendingQuestionItem[]): string {
  const lines: string[] = ['DSH 提问：'];
  questions.forEach((q, i) => {
    const header = q.header ? '[' + q.header + '] ' : '';
    lines.push((i + 1) + '. ' + header + q.question);
    if (q.detail) lines.push('   说明: ' + q.detail);
    if (q.options?.length) {
      lines.push('   选项: ' + q.options.map(o => o.label + (o.description ? ' — ' + o.description : '')).join(' | '));
    }
    if (q.multiSelect) lines.push('   multiSelect=true');
  });
  return lines.join('\n');
}

/** DSH blocking `user-questions/request` payload → a first-class attention request. */
export function normalizeDshQuestion(payload: Record<string, unknown>): AttentionRequest | null {
  if (payload.kind !== 'question_request') return null;
  const questionRequestId = typeof payload.request_id === 'string' ? payload.request_id.trim() : '';
  if (!questionRequestId) return null;
  const questions = sanitizeDshQuestions(payload.questions);
  if (!questions) return null;
  const sessionId = typeof payload.session_id === 'string' && payload.session_id ? payload.session_id : 'unknown';
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
  const agentId = typeof payload.agent_id === 'string' ? payload.agent_id : undefined;
  const callId = typeof payload.call_id === 'string' && payload.call_id ? payload.call_id : undefined;
  const timeoutMs = typeof payload.timeout_ms === 'number' && Number.isFinite(payload.timeout_ms) && payload.timeout_ms > 0
    ? Math.min(payload.timeout_ms, 60 * 60_000)
    : 120_000;
  const responseDeadline = new Date(Date.now() + timeoutMs).toISOString();
  const first = questions[0].question;
  const summaryBase = 'DSH 提问：' + first + (questions.length > 1 ? '（共 ' + questions.length + ' 题）' : '');
  const summary = summaryBase.slice(0, 400);
  // The summary only previews the first question (and a count). Any additional question, header, detail
  // or option — or a first question longer than 400 chars — is preserved as the full visible text.
  const hasMoreThanSummary = questions.length > 1
    || questions.some(q => q.header || q.detail || q.multiSelect || (q.options?.length ?? 0) > 0)
    || summaryBase.length > 400;
  return {
    id: 'dsh:question:' + questionRequestId,
    source: 'dsh',
    summary,
    ...(hasMoreThanSummary ? { evidenceText: questionVisibleText(questions) } : {}),
    class: 'decide',
    priority: 2,
    kind: 'decision',
    receivedAt: new Date().toISOString(),
    evidenceRefs: ['dsh:' + sessionId + ':question:' + questionRequestId],
    provenance: 'agent_request',
    noMerge: true,
    sourceRef: { questionRequestId, sessionId, cwd, agentId, callId, questions, responseDeadline },
  };
}
