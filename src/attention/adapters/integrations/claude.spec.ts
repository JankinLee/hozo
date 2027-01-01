import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { claudeApprovalHooksInstalled, claudeHookCapabilities, claudeHooksInstalled, claudeQuestionAnswers, claudeQuestionHooksInstalled, installClaudeHooks, normalizeClaudeHook, sanitizeClaudeQuestions, uninstallClaudeHooks } from './claude.js';

function tempSettings(initial?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-hook-'));
  const path = join(dir, 'settings.json');
  if (initial !== undefined) writeFileSync(path, JSON.stringify(initial, null, 2));
  return path;
}

const url = 'http://127.0.0.1:1234/hook/claude';
const token = 'tok';

test('install preserves existing hooks and adds hozo', () => {
  const path = tempSettings({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo existing' }] }] } });
  try {
  const r = installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['Stop', 'Notification'] });
  assert.equal(r.changed, true);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.hooks.Stop.length, 2);
  assert.equal(saved.hooks.Stop[0].hooks[0].command, 'echo existing');
  assert.equal(saved.hooks.Notification.length, 1);
  assert.ok(r.backup && existsSync(r.backup));
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test('install is idempotent for hozo entries', () => {
  const path = tempSettings({});
  try {
  installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['Stop'] });
  const r = installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['Stop'] });
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.hooks.Stop.length, 1);
  assert.equal(r.diff[0].startsWith('update'), true);
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test('uninstall removes only hozo hooks', () => {
  const path = tempSettings({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo keep' }] }] } });
  try {
  installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['Stop'] });
  const r = uninstallClaudeHooks({ settingsPath: path, confirm: true });
  assert.equal(r.removed, 1);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.hooks.Stop.length, 1);
  assert.equal(saved.hooks.Stop[0].hooks[0].command, 'echo keep');
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test('normalize Stop uses last_assistant_message', () => {
  const r = normalizeClaudeHook({ hook_event_name: 'Stop', session_id: 's1', last_assistant_message: 'done' });
  assert.equal(r?.class, 'outcome');
  assert.equal(r?.summary, 'done');
  assert.equal(r?.evidenceText, undefined, 'a short preview is not duplicated into evidenceText');
});

test('long Stop/SubagentStop/StopFailure/Interrupt preserve full last_assistant_message in evidenceText', () => {
  const last = 'final report ' + 'A'.repeat(450) + ' STOP_TAIL';
  for (const hookEventName of ['Stop', 'SubagentStop', 'StopFailure', 'Interrupt']) {
    const r = normalizeClaudeHook({ hook_event_name: hookEventName, session_id: 's1', last_assistant_message: last });
    assert.ok(r, hookEventName + ' normalizes');
    assert.equal(r!.summary.length, 400, hookEventName + ' summary stays a bounded display preview');
    assert.equal(r!.summary, last.slice(0, 400));
    assert.equal(r!.evidenceText, last, hookEventName + ' preserves the complete last message');
    assert.ok(r!.evidenceText!.includes('STOP_TAIL'));
  }
});

test('long Notification message keeps the complete message text without unknown payload fields', () => {
  const message = 'Claude 需要你的输入 ' + 'N'.repeat(500) + ' NOTIFICATION_TAIL';
  const r = normalizeClaudeHook({ hook_event_name: 'Notification', session_id: 's1', message, transcript_path: 'C:/secret/path', secret_field: 'sk-notification-secret' });
  assert.ok(r);
  assert.equal(r!.summary.length, 400);
  assert.equal(r!.evidenceText, message);
  assert.ok(r!.evidenceText!.includes('NOTIFICATION_TAIL'));
  const serialized = JSON.stringify(r);
  assert.equal(serialized.includes('sk-notification-secret'), false, 'unknown payload secrets are never stored');
  assert.equal(serialized.includes('C:/secret/path'), false, 'payload paths are not copied into the evidence text');
  const short = normalizeClaudeHook({ hook_event_name: 'Notification', session_id: 's1', message: 'hi' });
  assert.equal(short?.evidenceText, undefined);
});

test('PermissionRequest never copies raw tool_input into evidenceText even when huge', () => {
  const command = 'rm -rf ' + 'X'.repeat(800) + ' PERMISSION_RAW_TAIL';
  const r = normalizeClaudeHook({ hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'Bash', tool_input: { command } });
  assert.ok(r);
  assert.equal(r!.evidenceText, undefined);
  assert.ok(r!.summary.length <= 400);
  assert.equal(JSON.stringify(r).includes('PERMISSION_RAW_TAIL'), false, 'raw tool_input stays a privacy boundary');
});

test('normalize PermissionRequest is decide', () => {
  const r = normalizeClaudeHook({ hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'rm -rf x' } });
  assert.equal(r?.class, 'decide');
  assert.equal(r?.priority, 2);
  assert.match(r!.summary, /Bash/);
  assert.equal(r!.summary, 'Claude 请求批准：Bash', 'PermissionRequest summary carries only the tool name');
  assert.equal(r!.evidenceText, undefined, 'raw tool_input never enters evidenceText');
});

test('normalize unknown event is ignored', () => {
  assert.equal(normalizeClaudeHook({ hook_event_name: 'SessionStart' }), null);
});

test('installClaudeHooks gives PermissionRequest a long HTTP timeout (real Claude test) while other hooks stay 10s', () => {
  const path = tempSettings({});
  try {
  installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['Stop', 'PermissionRequest'] });
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.hooks.PermissionRequest[0].hooks[0].timeout, 600);
  assert.equal(saved.hooks.Stop[0].hooks[0].timeout, 10);
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});


test('normalized PermissionRequest has noMerge + sourceRef for the real source action', () => {
  const r = normalizeClaudeHook({ hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(r?.noMerge, true);
  assert.equal(r?.sourceRef?.hookEventName, 'PermissionRequest');
  assert.equal(r?.sourceRef?.toolName, 'Bash');
  assert.equal(typeof r?.sourceRef?.payloadHash, 'string');
  assert.equal(r?.sourceRef?.toolInput, undefined, 'sourceRef must not retain raw tool_input');
  assert.equal(String(r?.summary).includes('ls'), false, 'summary must not persist raw tool_input');
  const r2 = normalizeClaudeHook({ hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.notEqual(r2?.id, r?.id, 'same payload permission requests need a unique per-invocation id even across restarts');
});

test('R16 normalized Stop keeps sessionId, cwd, promptId in sourceRef (and other hook types are tagged truthfully)', () => {
  const sid = '11111111-1111-4111-8111-111111111111';
  const cwd = 'C:\\Project\\hozo';
  const r = normalizeClaudeHook({ hook_event_name: 'Stop', session_id: sid, cwd, prompt_id: 'prompt-1', last_assistant_message: 'done' });
  assert.equal(r?.sourceRef?.hookEventName, 'Stop');
  assert.equal(r?.sourceRef?.sessionId, sid);
  assert.equal(r?.sourceRef?.cwd, cwd);
  assert.equal(r?.sourceRef?.promptId, 'prompt-1');
  assert.equal(r?.sourceRef?.tool_input, undefined, 'must not leak raw payload into Stop sourceRef');
  const perm = normalizeClaudeHook({ hook_event_name: 'PermissionRequest', session_id: sid, cwd, prompt_id: 'prompt-1', tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(perm?.sourceRef?.hookEventName, 'PermissionRequest');
  assert.equal(perm?.sourceRef?.toolName, 'Bash');
  assert.equal(perm?.sourceRef?.toolInput, undefined);
  assert.equal(perm?.sourceRef?.cwd, cwd);
  const sub = normalizeClaudeHook({ hook_event_name: 'SubagentStop', session_id: sid, cwd, prompt_id: 'prompt-1', last_assistant_message: 'sub' });
  assert.equal(sub?.sourceRef?.hookEventName, 'SubagentStop');
  assert.equal(sub?.sourceRef?.sessionId, sid);
  assert.equal(sub?.sourceRef?.cwd, cwd);
  assert.equal(sub?.sourceRef?.promptId, 'prompt-1');
  const missing = normalizeClaudeHook({ hook_event_name: 'Stop', session_id: sid, last_assistant_message: 'done' });
  assert.equal(missing?.sourceRef?.cwd, '');
  assert.equal(missing?.sourceRef?.promptId, '');
});

test('Claude hook probes are capability-aware: http + supported events, PermissionRequest for approval, fail closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-probe-'));
  try {
    const write = (name: string, value: string) => { const p = join(dir, name); writeFileSync(p, value, 'utf8'); return p; };
    const json = (name: string, value: unknown) => write(name, JSON.stringify(value));
    const hook = (url: string, extra: Record<string, unknown> = {}) => ({ type: 'http', url, ...extra });
    const hozoUrl = 'http://127.0.0.1:9/hook/claude';
    const absent = join(dir, 'absent.json');
    const nonHozo = json('non.json', { hooks: { PermissionRequest: [{ matcher: '', hooks: [hook('http://127.0.0.1:9/other')] }] } });
    const stopOnly = json('stop.json', { hooks: { Stop: [{ matcher: '', hooks: [hook(hozoUrl)] }] } });
    const permissionRequest = json('perm.json', { hooks: { PermissionRequest: [{ matcher: '', hooks: [hook(hozoUrl, { headers: { Authorization: 'Bearer secret' } })] }] } });
    const nonHttp = json('cmd.json', { hooks: { PermissionRequest: [{ matcher: '', hooks: [{ type: 'command', url: hozoUrl }] }] } });
    const noType = json('notype.json', { hooks: { PermissionRequest: [{ matcher: '', hooks: [{ url: hozoUrl }] }] } });
    const unknownEvent = json('unknown-event.json', { hooks: { SessionEnd: [{ matcher: '', hooks: [hook(hozoUrl)] }] } });
    const nonArrayHooks = json('nonarray.json', { hooks: { PermissionRequest: { matcher: '', hooks: [hook(hozoUrl)] } } });
    const nonArrayHandlers = json('nonarray-handlers.json', { hooks: { PermissionRequest: [{ matcher: '', hooks: 'nope' }] } });
    const malformed = write('malformed.json', '{ not json');
    const nonObject = json('array.json', ['not', 'an', 'object']);

    assert.deepEqual(claudeHookCapabilities(absent), { observe: false, approval: false, question: false });
    assert.deepEqual(claudeHookCapabilities(nonHozo), { observe: false, approval: false, question: false });
    assert.deepEqual(claudeHookCapabilities(stopOnly), { observe: true, approval: false, question: false });
    assert.equal(claudeHooksInstalled(stopOnly), true, 'Stop is one of the supported observation events');
    assert.equal(claudeApprovalHooksInstalled(stopOnly), false, 'Stop alone must not mark approval available');
    assert.deepEqual(claudeHookCapabilities(permissionRequest), { observe: true, approval: true, question: false });
    assert.equal(claudeApprovalHooksInstalled(permissionRequest), true);
    for (const [label, path] of [
      ['non-http handler', nonHttp],
      ['missing type', noType],
      ['unknown event', unknownEvent],
      ['non-array event list', nonArrayHooks],
      ['non-array handlers', nonArrayHandlers],
      ['malformed JSON', malformed],
      ['non-object settings', nonObject],
    ] as const) {
      assert.deepEqual(claudeHookCapabilities(path), { observe: false, approval: false, question: false }, label);
      assert.equal(claudeHooksInstalled(path), false, label + ' general probe');
      assert.equal(claudeApprovalHooksInstalled(path), false, label + ' approval probe');
      assert.equal(claudeQuestionHooksInstalled(path), false, label + ' question probe');
    }
    const serialized = JSON.stringify(claudeHookCapabilities(permissionRequest));
    assert.equal(serialized.includes('secret'), false, 'probe returns booleans only, no token or path');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const questionFixture = () => [
  { question: 'Which mode?', header: 'Mode', multiSelect: false, options: [{ label: 'Fast', description: 'quick' }, { label: 'Safe' }], secret_unknown: 'DROP-ME-UNKNOWN' },
  { question: 'Which features?', header: 'Features', multiSelect: true, options: [{ label: 'Alpha' }, { label: 'Beta' }, { label: 'Gamma' }] },
];

test('default Claude install adds AskUserQuestion-only PreToolUse/PostToolUse hooks with long PreToolUse timeout and keeps the six existing events', () => {
  const path = tempSettings({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo user' }] }] } });
  try {
    const r = installClaudeHooks({ settingsPath: path, url, token, confirm: true });
    assert.equal(r.changed, true);
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    for (const event of ['Stop', 'SubagentStop', 'Notification', 'PermissionRequest', 'StopFailure', 'Interrupt']) {
      assert.ok(Array.isArray(saved.hooks[event]) && saved.hooks[event].length >= 1, event + ' still installed');
    }
    assert.equal(saved.hooks.Stop[0].hooks[0].command, 'echo user', 'existing user hook preserved');
    const hozo = (event: string) => saved.hooks[event].flatMap((e: any) => e.hooks).find((h: any) => h.url === url);
    assert.equal(hozo('Stop').timeout, 10);
    assert.equal(hozo('Notification').timeout, 10);
    assert.equal(hozo('PermissionRequest').timeout, 600);
    const pre = saved.hooks.PreToolUse.find((e: any) => e.matcher === 'AskUserQuestion');
    const post = saved.hooks.PostToolUse.find((e: any) => e.matcher === 'AskUserQuestion');
    assert.ok(pre && post, 'PreToolUse/PostToolUse AskUserQuestion entries installed');
    assert.equal(pre.hooks[0].type, 'http'); assert.equal(pre.hooks[0].url, url); assert.equal(pre.hooks[0].timeout, 600);
    assert.equal(post.hooks[0].timeout, 10);
    assert.equal(saved.hooks.PreToolUse.some((e: any) => e.matcher !== 'AskUserQuestion' && e.hooks.some((h: any) => h.url === url)), false, 'no broad PreToolUse Hozo hook');
    assert.equal(saved.hooks.PostToolUse.some((e: any) => e.matcher !== 'AskUserQuestion' && e.hooks.some((h: any) => h.url === url)), false);
    assert.deepEqual(claudeHookCapabilities(path), { observe: true, approval: true, question: true });
    assert.equal(claudeQuestionHooksInstalled(path), true);
    // Re-install updates in place without duplicating the Hozo handler.
    const before = JSON.stringify(saved);
    const again = installClaudeHooks({ settingsPath: path, url, token, confirm: true });
    const saved2 = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(JSON.stringify(saved2), before, 're-install keeps one Hozo handler per event/matcher');
    assert.ok(again.diff.length > 0);
  } finally { rmSync(dirname(path), { recursive: true, force: true }); }
});

test('Claude install migrates legacy/broad question hooks to the AskUserQuestion matcher and uninstall cleans them up', () => {
  const path = tempSettings({ hooks: {
    PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'echo keep-pre' }, { type: 'http', url, timeout: 10, headers: { Authorization: 'Bearer old' } }] }],
    PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'http', url, timeout: 10, headers: { Authorization: 'Bearer old' } }] }],
    AskUserQuestion: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: 'echo keep-ask' }] }],
  } });
  try {
    // Custom user key must not be touched.
    const r = installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['PreToolUse', 'PostToolUse'] });
    assert.ok(r.diff.includes('update PreToolUse')); assert.ok(r.diff.includes('update PostToolUse'));
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    const preUser = saved.hooks.PreToolUse.find((e: any) => e.matcher === '');
    assert.deepEqual(preUser.hooks.map((h: any) => h.command ?? h.url), ['echo keep-pre'], 'broad PreToolUse Hozo handler removed, user command kept');
    const pre = saved.hooks.PreToolUse.filter((e: any) => e.matcher === 'AskUserQuestion');
    assert.equal(pre.length, 1); assert.equal(pre[0].hooks.length, 1); assert.equal(pre[0].hooks[0].url, url); assert.equal(pre[0].hooks[0].timeout, 600);
    const post = saved.hooks.PostToolUse;
    assert.equal(post.length, 1); assert.equal(post[0].matcher, 'AskUserQuestion'); assert.equal(post[0].hooks[0].timeout, 10);
    assert.equal(saved.hooks.AskUserQuestion[0].hooks[0].command, 'echo keep-ask', 'unrelated event preserved');
    assert.deepEqual(claudeHookCapabilities(path), { observe: false, approval: false, question: true });
    // Existing non-Hozo AskUserQuestion entry is reused (handler appended), preserving the user's handler.
    writeFileSync(path, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: 'echo user-ask' }] }] } }));
    installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['PreToolUse', 'PostToolUse'] });
    const reused = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(reused.hooks.PreToolUse.length, 1);
    assert.deepEqual(reused.hooks.PreToolUse[0].hooks.map((h: any) => h.command ?? h.url), ['echo user-ask', url]);
    assert.equal(claudeQuestionHooksInstalled(path), true);
    // Uninstall removes only Hozo question handlers and preserves user handlers/matchers.
    const un = uninstallClaudeHooks({ settingsPath: path, confirm: true });
    assert.equal(un.removed, 2);
    const after = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(after.hooks.PreToolUse[0].hooks[0].command, 'echo user-ask');
    assert.equal(after.hooks.PreToolUse[0].matcher, 'AskUserQuestion');
    assert.equal(after.hooks.PostToolUse, undefined, 'Hozo-only entry removed on uninstall');
    assert.equal(claudeQuestionHooksInstalled(path), false);
  } finally { rmSync(dirname(path), { recursive: true, force: true }); }
});

test('Claude question probe requires BOTH PreToolUse and PostToolUse Hozo http hooks with the exact AskUserQuestion matcher', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-qprobe-'));
  try {
    const write = (name: string, value: unknown) => { const p = join(dir, name); writeFileSync(p, JSON.stringify(value)); return p; };
    const handler = (extra: Record<string, unknown> = {}) => ({ type: 'http', url, ...extra });
    const preOnly = write('pre.json', { hooks: { PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [handler()] }] } });
    const postOnly = write('post.json', { hooks: { PostToolUse: [{ matcher: 'AskUserQuestion', hooks: [handler()] }] } });
    const both = write('both.json', { hooks: {
      PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [handler({ timeout: 600 })] }],
      PostToolUse: [{ matcher: 'AskUserQuestion', hooks: [handler({ timeout: 10 })] }],
    } });
    const emptyMatcher = write('empty.json', { hooks: {
      PreToolUse: [{ matcher: '', hooks: [handler()] }],
      PostToolUse: [{ matcher: '', hooks: [handler()] }],
    } });
    const otherMatcher = write('other.json', { hooks: {
      PreToolUse: [{ matcher: 'AskUserQuestion|Bash', hooks: [handler()] }],
      PostToolUse: [{ matcher: 'AskUserQuestion', hooks: [handler()] }],
    } });
    const nonHttp = write('cmd.json', { hooks: {
      PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', url }] }],
      PostToolUse: [{ matcher: 'AskUserQuestion', hooks: [handler()] }],
    } });
    assert.equal(claudeHookCapabilities(preOnly).question, false);
    assert.equal(claudeHookCapabilities(postOnly).question, false);
    assert.deepEqual(claudeHookCapabilities(both), { observe: false, approval: false, question: true }, 'question hooks alone do not count as observation hooks');
    assert.equal(claudeHookCapabilities(emptyMatcher).question, false, 'empty matcher is broad interception, not a question hook');
    assert.equal(claudeHookCapabilities(otherMatcher).question, false, 'matcher must match AskUserQuestion only');
    assert.equal(claudeHookCapabilities(nonHttp).question, false, 'command/non-http handler does not count');
    assert.equal(claudeQuestionHooksInstalled(both), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('normalize Claude PreToolUse AskUserQuestion projects a stable noMerge question request without answers/annotations/raw payload', () => {
  const questions = questionFixture();
  const payload: Record<string, unknown> = {
    hook_event_name: 'PreToolUse', session_id: 'sid-1', tool_use_id: 'toolu_1', tool_name: 'AskUserQuestion', cwd: 'F:/proj', prompt_id: 'p1',
    tool_input: { questions, answers: { 'Which mode?': 'ANSWER-MUST-NOT-PERSIST' }, annotations: { secret: 'ANNOTATION-MUST-NOT-PERSIST' }, extra_top: 'RAW-TOP-MUST-NOT-PERSIST' },
    secret_payload: 'PAYLOAD-SECRET-MUST-NOT-PERSIST',
  };
  const r = normalizeClaudeHook(payload);
  assert.ok(r);
  assert.equal(r!.id, 'claude-question:sid-1:toolu_1');
  assert.equal(r!.noMerge, true);
  assert.equal(r!.class, 'decide'); assert.equal(r!.kind, 'decision'); assert.equal(r!.priority, 2);
  assert.equal(r!.provenance, 'agent_request');
  assert.equal(r!.summary, 'Claude 提问：Which mode?（共 2 题）');
  assert.match(r!.evidenceText ?? '', /Claude 提问：/);
  assert.match(r!.evidenceText ?? '', /\[Mode\] Which mode\?/);
  assert.match(r!.evidenceText ?? '', /Fast — quick/);
  assert.match(r!.evidenceText ?? '', /multiSelect=true/);
  assert.deepEqual(r!.sourceRef?.questions, [
    { id: 'q1', question: 'Which mode?', header: 'Mode', options: [{ label: 'Fast', description: 'quick' }, { label: 'Safe' }] },
    { id: 'q2', question: 'Which features?', header: 'Features', multiSelect: true, options: [{ label: 'Alpha' }, { label: 'Beta' }, { label: 'Gamma' }] },
  ]);
  assert.equal(r!.sourceRef?.hookEventName, 'PreToolUse');
  assert.equal(r!.sourceRef?.sessionId, 'sid-1'); assert.equal(r!.sourceRef?.toolUseId, 'toolu_1'); assert.equal(r!.sourceRef?.toolName, 'AskUserQuestion');
  assert.equal(r!.sourceRef?.cwd, 'F:/proj'); assert.equal(r!.sourceRef?.promptId, 'p1');
  const serialized = JSON.stringify(r);
  for (const needle of ['DROP-ME-UNKNOWN', 'ANSWER-MUST-NOT-PERSIST', 'ANNOTATION-MUST-NOT-PERSIST', 'RAW-TOP-MUST-NOT-PERSIST', 'PAYLOAD-SECRET-MUST-NOT-PERSIST', 'secret_unknown', 'extra_top']) {
    assert.equal(serialized.includes(needle), false, 'normalized request must not retain ' + needle);
  }
  const again = normalizeClaudeHook(payload);
  assert.equal(again?.id, r!.id, 'stable id for the same session_id + tool_use_id');
});

test('normalize Claude question fails closed on duplicate question text, missing ids and invalid structures; non-question hooks never produce requests', () => {
  const base = (tool_input: unknown, extra: Record<string, unknown> = {}) => ({ hook_event_name: 'PreToolUse', session_id: 's1', tool_use_id: 'toolu_1', tool_name: 'AskUserQuestion', tool_input, ...extra });
  const q = (over: Record<string, unknown> = {}) => ({ question: 'Pick?', header: 'H', options: [{ label: 'A' }], ...over });
  assert.equal(normalizeClaudeHook(base({ questions: [q(), q()] })), null, 'duplicate question text would collide answers keys');
  assert.equal(normalizeClaudeHook(base({ questions: [q()] }, { tool_use_id: undefined })), null, 'missing tool_use_id rejected');
  assert.equal(normalizeClaudeHook(base({ questions: [q()] }, { session_id: undefined })), null, 'missing session_id rejected');
  assert.equal(normalizeClaudeHook(base({ questions: [q()] }, { session_id: '   ' })), null);
  for (const bad of [
    { questions: [] },
    { questions: [q({ question: '' })] },
    { questions: [q({ options: [] })] },
    { questions: [q({ options: 'nope' })] },
    { questions: [q({ options: [{ label: 'A' }, { label: 'A' }] })] },
    { questions: [q({ options: [{ label: '' }] })] },
    { questions: [q({ options: [{ label: 'A', description: 1 }] })] },
    { questions: [q({ header: 1 })] },
    { questions: [q({ multiSelect: 'yes' })] },
    {},
  ]) {
    assert.equal(normalizeClaudeHook(base(bad)), null, 'invalid question structure rejected: ' + JSON.stringify(bad));
  }
  assert.equal(normalizeClaudeHook({ hook_event_name: 'PreToolUse', session_id: 's1', tool_use_id: 't1', tool_name: 'Bash', tool_input: { command: 'ls' } }), null, 'other PreToolUse tools are never requests');
  assert.equal(normalizeClaudeHook({ hook_event_name: 'PostToolUse', session_id: 's1', tool_use_id: 't1', tool_name: 'AskUserQuestion', tool_response: { answers: {} } }), null, 'PostToolUse is evidence only, never a request');
  assert.equal(normalizeClaudeHook({ hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'AskUserQuestion', tool_input: { questions: [q()] } }), null, 'PermissionRequest AskUserQuestion must not become an approval card');
  assert.equal(sanitizeClaudeQuestions([q()])?.length, 1);
  assert.equal(sanitizeClaudeQuestions(null), null);
});

test('claudeQuestionAnswers maps validated answers to Claude keys: custom overrides single-select and multi-select joins labels with comma-space', () => {
  const questions = sanitizeClaudeQuestions(questionFixture())!;
  const mapped = claudeQuestionAnswers(questions, [
    { id: 'q1', selected: [], custom: 'Custom mode' },
    { id: 'q2', selected: ['Alpha', 'Gamma'] },
  ]);
  assert.deepEqual({ ...mapped }, { 'Which mode?': 'Custom mode', 'Which features?': 'Alpha, Gamma' });
  const picked = claudeQuestionAnswers(questions, [
    { id: 'q1', selected: ['Safe'] },
    { id: 'q2', selected: ['Beta'], custom: 'plus this' },
  ]);
  assert.deepEqual({ ...picked }, { 'Which mode?': 'Safe', 'Which features?': 'Beta, plus this' });
  assert.equal(claudeQuestionAnswers(questions, [{ id: 'q1', selected: ['Safe'] }]), null, 'missing answer rejected');
  assert.equal(claudeQuestionAnswers(questions, [{ id: 'q1', selected: [] }, { id: 'q2', selected: ['Alpha'] }]), null, 'empty answer rejected');
});

test('Claude install removes Hozo handlers from broad Pre/Post entries even when a correct AskUserQuestion entry already exists', () => {
  const path = tempSettings({ hooks: {
    PreToolUse: [
      { matcher: 'AskUserQuestion', hooks: [{ type: 'http', url, timeout: 600, headers: { Authorization: 'Bearer old' } }, { type: 'command', command: 'echo keep-ask' }] },
      { matcher: '', hooks: [{ type: 'command', command: 'echo keep-broad' }, { type: 'http', url, timeout: 10, headers: { Authorization: 'Bearer old' } }] },
    ],
    PostToolUse: [
      { matcher: 'AskUserQuestion', hooks: [{ type: 'http', url, timeout: 10, headers: { Authorization: 'Bearer old' } }] },
      { matcher: 'Bash', hooks: [{ type: 'http', url, timeout: 10, headers: { Authorization: 'Bearer old' } }, { type: 'command', command: 'echo keep-bash' }] },
    ],
  } });
  try {
    const r = installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['PreToolUse', 'PostToolUse'] });
    assert.ok(r.diff.includes('update PreToolUse')); assert.ok(r.diff.includes('update PostToolUse'));
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    const preAsk = saved.hooks.PreToolUse.filter((e: any) => e.matcher === 'AskUserQuestion');
    assert.equal(preAsk.length, 1);
    assert.deepEqual(preAsk[0].hooks.map((h: any) => h.command ?? h.url), [url, 'echo keep-ask'], 'exact entry deduped to one Hozo handler and user handler kept');
    assert.equal(preAsk[0].hooks.filter((h: any) => h.url === url).length, 1);
    const preBroad = saved.hooks.PreToolUse.find((e: any) => e.matcher === '');
    assert.ok(preBroad, 'user broad entry kept');
    assert.deepEqual(preBroad.hooks.map((h: any) => h.command ?? h.url), ['echo keep-broad'], 'broad Hozo handler removed even though exact entry existed');
    const postAsk = saved.hooks.PostToolUse.find((e: any) => e.matcher === 'AskUserQuestion');
    assert.equal(postAsk.hooks.length, 1); assert.equal(postAsk.hooks[0].url, url);
    const postBash = saved.hooks.PostToolUse.find((e: any) => e.matcher === 'Bash');
    assert.deepEqual(postBash.hooks.map((h: any) => h.command ?? h.url), ['echo keep-bash'], 'wrong-matcher Hozo handler removed, user handler kept');
    assert.deepEqual(claudeHookCapabilities(path), { observe: false, approval: false, question: true });
    const un = uninstallClaudeHooks({ settingsPath: path, confirm: true });
    assert.equal(un.removed, 2);
    const after = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(after.hooks.PreToolUse.find((e: any) => e.matcher === 'AskUserQuestion').hooks.map((h: any) => h.command ?? h.url), ['echo keep-ask']);
    assert.deepEqual(after.hooks.PostToolUse.find((e: any) => e.matcher === 'Bash').hooks.map((h: any) => h.command ?? h.url), ['echo keep-bash']);
    assert.equal(claudeQuestionHooksInstalled(path), false);
  } finally { rmSync(dirname(path), { recursive: true, force: true }); }
});

test('Claude install migrates broad Pre/Post entries even when they precede a correct AskUserQuestion entry', () => {
  const oldUrl = 'http://127.0.0.1:4444/hook/claude';
  const path = tempSettings({ hooks: {
    PreToolUse: [
      { matcher: '', hooks: [{ type: 'command', command: 'echo keep-broad-pre' }, { type: 'http', url: oldUrl, timeout: 10, headers: { Authorization: 'Bearer old' } }] },
      { matcher: 'AskUserQuestion', hooks: [{ type: 'http', url: oldUrl, timeout: 600, headers: { Authorization: 'Bearer old' } }, { type: 'command', command: 'echo keep-exact-pre' }] },
    ],
    PostToolUse: [
      { matcher: 'Bash', hooks: [{ type: 'http', url: oldUrl, timeout: 10, headers: { Authorization: 'Bearer old' } }, { type: 'command', command: 'echo keep-bash-post' }] },
      { matcher: 'AskUserQuestion', hooks: [{ type: 'http', url: oldUrl, timeout: 10, headers: { Authorization: 'Bearer old' } }, { type: 'command', command: 'echo keep-exact-post' }] },
    ],
  } });
  try {
    const r = installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['PreToolUse', 'PostToolUse'] });
    assert.equal(r.changed, true);
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    const preBroad = saved.hooks.PreToolUse.find((e: any) => e.matcher === '');
    assert.ok(preBroad, 'the user broad entry keeps its original matcher');
    assert.deepEqual(preBroad.hooks.map((h: any) => h.command ?? h.url), ['echo keep-broad-pre'], 'only the Hozo handler is removed from the broad entry');
    const preAsk = saved.hooks.PreToolUse.filter((e: any) => e.matcher === 'AskUserQuestion');
    assert.equal(preAsk.length, 1, 'Hozo does not create a second AskUserQuestion entry');
    assert.deepEqual(preAsk[0].hooks.map((h: any) => h.command ?? h.url), [url, 'echo keep-exact-pre']);
    const postBroad = saved.hooks.PostToolUse.find((e: any) => e.matcher === 'Bash');
    assert.ok(postBroad, 'the user Bash entry keeps its matcher');
    assert.deepEqual(postBroad.hooks.map((h: any) => h.command ?? h.url), ['echo keep-bash-post']);
    const postAsk = saved.hooks.PostToolUse.filter((e: any) => e.matcher === 'AskUserQuestion');
    assert.equal(postAsk.length, 1);
    assert.deepEqual(postAsk[0].hooks.map((h: any) => h.command ?? h.url), [url, 'echo keep-exact-post']);
    assert.equal(postAsk[0].hooks[0].headers.Authorization, 'Bearer ' + token, 'stale Hozo token is refreshed');
    assert.deepEqual(claudeHookCapabilities(path), { observe: false, approval: false, question: true });
    const un = uninstallClaudeHooks({ settingsPath: path, confirm: true });
    assert.equal(un.removed, 2);
    const after = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(after.hooks.PreToolUse.find((e: any) => e.matcher === '').hooks.map((h: any) => h.command ?? h.url), ['echo keep-broad-pre']);
    assert.deepEqual(after.hooks.PreToolUse.find((e: any) => e.matcher === 'AskUserQuestion').hooks.map((h: any) => h.command ?? h.url), ['echo keep-exact-pre']);
    assert.deepEqual(after.hooks.PostToolUse.find((e: any) => e.matcher === 'Bash').hooks.map((h: any) => h.command ?? h.url), ['echo keep-bash-post']);
    assert.deepEqual(after.hooks.PostToolUse.find((e: any) => e.matcher === 'AskUserQuestion').hooks.map((h: any) => h.command ?? h.url), ['echo keep-exact-post']);
  } finally { rmSync(dirname(path), { recursive: true, force: true }); }
});

test('real Claude Code 2.1.283 host fixture: PreToolUse normalizes and PostToolUse echoes the exact answers Hozo formats', () => {
  const fixturePath = join(process.cwd(), 'src', 'attention', 'adapters', 'integrations', 'fixtures', 'claude-askuserquestion-host-2.1.283.json');
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
  assert.equal(fixture.capture.host, 'Claude Code 2.1.283');
  assert.equal(fixture.capture.sanitized, true);
  const normalized = normalizeClaudeHook(fixture.preToolUse);
  assert.ok(normalized);
  assert.equal(normalized!.id, 'claude-question:00000000-0000-4000-8000-000000000001:toolu_mock_q1');
  assert.equal(normalized!.noMerge, true);
  assert.equal(normalized!.summary, 'Claude 提问：Which mode?（共 3 题）');
  assert.match(normalized!.evidenceText ?? '', /\[Features\] Which features\?/);
  assert.match(normalized!.evidenceText ?? '', /Alpha — first/);
  assert.equal(normalized!.sourceRef?.hookEventName, 'PreToolUse');
  assert.equal(normalized!.sourceRef?.toolName, 'AskUserQuestion');
  assert.equal(normalized!.sourceRef?.toolUseId, 'toolu_mock_q1');
  assert.equal(normalized!.sourceRef?.promptId, '00000000-0000-4000-8000-000000000002');
  assert.equal(normalized!.sourceRef?.cwd, '<redacted-workspace>');
  const questions = normalized!.sourceRef!.questions as any[];
  assert.deepEqual(questions, sanitizeClaudeQuestions(fixture.preToolUse.tool_input.questions));
  assert.deepEqual(questions.map(q => q.id), ['q1', 'q2', 'q3']);
  assert.equal(questions[1].multiSelect, true);
  assert.equal((questions[0] as any).options?.[0]?.description, 'quick');
  assert.equal(JSON.stringify(normalized).includes('CUSTOM-HOST-E2E-NOTE'), false, 'the normalized request never carries answers');
  assert.equal(JSON.stringify(normalized).includes('<redacted-transcript-path>'), false, 'unknown payload fields are not copied');
  // PostToolUse is evidence-only, never a new request.
  assert.equal(normalizeClaudeHook(fixture.postToolUse), null);
  // Real host PermissionRequest AskUserQuestion is never claimed as an approval card.
  assert.equal(fixture.permissionRequestAskUserQuestion.hook_event_name, 'PermissionRequest');
  assert.equal(fixture.permissionRequestAskUserQuestion.tool_name, 'AskUserQuestion');
  assert.equal(normalizeClaudeHook(fixture.permissionRequestAskUserQuestion), null);
  // Real Claude 2.1.283 echo: answers keyed by question text; multiSelect joined with ', '; custom text used directly.
  const answers = claudeQuestionAnswers(questions, [
    { id: 'q1', selected: ['Safe'] },
    { id: 'q2', selected: ['Alpha', 'Gamma'] },
    { id: 'q3', selected: [], custom: 'CUSTOM-HOST-E2E-NOTE' },
  ]);
  assert.deepEqual({ ...answers }, fixture.postToolUse.tool_response.answers);
  assert.deepEqual(fixture.postToolUse.tool_response.answers, {
    'Which mode?': 'Safe', 'Which features?': 'Alpha, Gamma', 'Anything else?': 'CUSTOM-HOST-E2E-NOTE',
  });
  assert.equal(fixture.postToolUse.tool_use_id, fixture.preToolUse.tool_use_id);
  assert.equal(fixture.postToolUse.tool_input.answers['Which features?'], 'Alpha, Gamma', 'real host puts the echoed answers map in PostToolUse tool_input as well');
});
