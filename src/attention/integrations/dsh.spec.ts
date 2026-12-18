import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { dshPluginInstalled, dshRegisteredProfiles, installDshPlugin, normalizeDshEvent, uninstallDshPlugin } from './dsh.js';

test('completed turn is outcome', () => {
  const r = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 1, reason: { kind: 'completed' }, text: 'done' });
  assert.equal(r?.class, 'outcome');
  assert.equal(r?.summary, 'done');
});

test('completed turns keep the source class outcome; semantic classification is the LLM judge job', () => {
  const text = '最终版已安装并通过 593/593 tests。等待你的实际体验结论：接受，Goal 完成 / 退回：具体 blocker。';
  const r = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 170, reason: { kind: 'completed' }, text });
  assert.equal(r?.class, 'outcome');
  assert.equal(r?.priority, 1);
  assert.equal(r?.kind, 'status');
  const negated = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 171, reason: { kind: 'completed' }, text: '构建完成。无需回复，仅供知悉。' });
  assert.equal(negated?.class, 'outcome');
});

test('blocked turn is decide', () => {
  const r = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 1, reason: { kind: 'blocked' }, text: 'need input' });
  assert.equal(r?.class, 'decide');
  assert.equal(r?.priority, 2);
});

test('error turn is signal', () => {
  const r = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 1, reason: { kind: 'error' } });
  assert.equal(r?.class, 'signal');
  assert.equal(r?.kind, 'error');
});

test('approval tool call is decide', () => {
  const r = normalizeDshEvent({ kind: 'tool_call', session_id: 's1', turn: 1, tool: 'request_approval', arguments: '{}' });
  assert.equal(r?.class, 'decide');
  assert.match(r!.summary, /request_approval/);
});

test('turn_end keeps session/turn identity for DSH burst coalescing', () => {
  const r = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 2, reason: { kind: 'completed' }, text: 'done' });
  assert.deepEqual(r?.sourceRef, { sessionId: 's1', turn: 2 });
  assert.equal(r?.id, 'dsh:s1:turn_end:2');
  assert.deepEqual(r?.evidenceRefs, ['dsh:s1:2']);
  assert.equal(r?.provenance, 'agent_output');
  assert.equal(r?.noMerge, undefined);
  const noTurn = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', reason: { kind: 'completed' }, text: 'x' });
  assert.deepEqual(noTurn?.sourceRef, { sessionId: 's1' });
  const blocked = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 3, reason: { kind: 'blocked' }, text: 'need input' });
  assert.equal(blocked?.class, 'decide');
  assert.deepEqual(blocked?.sourceRef, { sessionId: 's1', turn: 3 });
});


test('detects profiles that registered the plugin', () => {
  const home = mkdtempSync(join(tmpdir(), 'hozo-dsh-'));
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true });
  writeFileSync(join(home, 'profiles', 'desktop', 'package.json'), JSON.stringify({ dependencies: { 'dsh-hozo-attention': 'link:../../plugins/dsh-hozo-attention' } }));
  assert.deepEqual(dshRegisteredProfiles(home), ['desktop']);
  assert.deepEqual(dshRegisteredProfiles(join(home, 'missing')), []);
});
test('install and uninstall into temp DSH home', () => {
  const home = mkdtempSync(join(tmpdir(), 'hozo-dsh-'));
  const sourceDir = resolve('integrations/dsh-plugin');
  const installed = installDshPlugin({ confirm: true, home, sourceDir });
  assert.ok(existsSync(join(installed.target, 'package.json')));
  assert.ok(existsSync(join(installed.target, 'index.js')));
  assert.equal(dshPluginInstalled(home), true);
  assert.ok(existsSync(join(home, 'hozo-attention.json')));
  const removed = uninstallDshPlugin({ confirm: true, home });
  assert.equal(removed.removed, true);
  assert.equal(dshPluginInstalled(home), false);
});
