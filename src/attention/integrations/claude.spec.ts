import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { installClaudeHooks, normalizeClaudeHook, uninstallClaudeHooks } from './claude.js';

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
  const r = installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['Stop', 'Notification'] });
  assert.equal(r.changed, true);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.hooks.Stop.length, 2);
  assert.equal(saved.hooks.Stop[0].hooks[0].command, 'echo existing');
  assert.equal(saved.hooks.Notification.length, 1);
  assert.ok(r.backup && existsSync(r.backup));
});

test('install is idempotent for hozo entries', () => {
  const path = tempSettings({});
  installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['Stop'] });
  const r = installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['Stop'] });
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.hooks.Stop.length, 1);
  assert.equal(r.diff[0].startsWith('update'), true);
});

test('uninstall removes only hozo hooks', () => {
  const path = tempSettings({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo keep' }] }] } });
  installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['Stop'] });
  const r = uninstallClaudeHooks({ settingsPath: path, confirm: true });
  assert.equal(r.removed, 1);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.hooks.Stop.length, 1);
  assert.equal(saved.hooks.Stop[0].hooks[0].command, 'echo keep');
});

test('normalize Stop uses last_assistant_message', () => {
  const r = normalizeClaudeHook({ hook_event_name: 'Stop', session_id: 's1', last_assistant_message: 'done' });
  assert.equal(r?.class, 'outcome');
  assert.equal(r?.summary, 'done');
});

test('normalize PermissionRequest is decide', () => {
  const r = normalizeClaudeHook({ hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'rm -rf x' } });
  assert.equal(r?.class, 'decide');
  assert.equal(r?.priority, 2);
  assert.match(r!.summary, /Bash/);
});

test('normalize unknown event is ignored', () => {
  assert.equal(normalizeClaudeHook({ hook_event_name: 'SessionStart' }), null);
});

test('installClaudeHooks gives PermissionRequest a long HTTP timeout (real Claude test) while other hooks stay 10s', () => {
  const path = tempSettings({});
  installClaudeHooks({ settingsPath: path, url, token, confirm: true, events: ['Stop', 'PermissionRequest'] });
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.hooks.PermissionRequest[0].hooks[0].timeout, 600);
  assert.equal(saved.hooks.Stop[0].hooks[0].timeout, 10);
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
