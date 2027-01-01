import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { dshPluginInstalled, dshRegisteredProfiles, installDshPlugin, normalizeDshApproval, normalizeDshEvent, normalizeDshQuestion, uninstallDshPlugin } from './dsh.js';

test('DSH plugin manifest covers legacy DSH through 0.4 and gates 0.5+', () => {
  const manifest = JSON.parse(readFileSync(resolve('integrations/dsh-plugin/package.json'), 'utf8'));
  assert.equal(manifest.engines?.dsh, '>=0.2.2-rc.5 <0.5.0-0', 'widen this only after verifying the plugin against the new DSH line');
});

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
  assert.deepEqual(r?.sourceRef, { sessionId: 's1' }, 'tool_call snapshot carries the stable source session');
});

test('long turn_end keeps full assistant text in evidenceText while summary stays a 400-char preview', () => {
  const text = 'turn-start ' + 'A'.repeat(450) + ' TURN_END_TAIL ' + 'Z'.repeat(300);
  const r = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 2, reason: { kind: 'completed' }, text });
  assert.ok(r);
  assert.equal(r!.summary.length, 400);
  assert.equal(r!.summary, text.slice(0, 400));
  assert.equal(r!.evidenceText, text, 'the complete last assistant text is preserved verbatim');
  assert.ok(r!.evidenceText!.includes('TURN_END_TAIL'));
  const short = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 3, reason: { kind: 'completed' }, text: 'done' });
  assert.equal(short?.evidenceText, undefined, 'short text is not duplicated into evidenceText');
  const fallback = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 4, reason: { kind: 'error' } });
  assert.equal(fallback?.evidenceText, undefined);
});

test('long approval keeps the complete visible explanation without raw tool arguments', () => {
  const reason = '需要运行发布脚本 ' + 'R'.repeat(500) + ' APPROVAL_REASON_TAIL';
  const payload = {
    kind: 'approval_request', request_id: 'ap-long', session_id: 's1', tool_name: 'bash', reason,
    tool_input: { command: 'sk-raw-args-should-not-leak' }, arguments: 'RAW-ARG-TAIL',
  };
  const r = normalizeDshApproval(payload);
  assert.ok(r);
  assert.equal(r!.summary.length, 400);
  assert.equal(r!.evidenceText, 'DSH 请求批准：bash — ' + reason);
  assert.ok(r!.evidenceText!.endsWith('APPROVAL_REASON_TAIL'));
  const serialized = JSON.stringify(r);
  assert.equal(serialized.includes('sk-raw-args-should-not-leak'), false, 'unknown raw tool input is never stored');
  assert.equal(serialized.includes('RAW-ARG-TAIL'), false, 'raw arguments are never stored');
  const short = normalizeDshApproval({ kind: 'approval_request', request_id: 'ap-short', tool_name: 'bash', reason: 'run tests' });
  assert.equal(short?.evidenceText, undefined, 'a short approval preview is not duplicated');
});

test('long or multi-question requests keep complete visible questions, details and options in evidenceText', () => {
  const longQuestion = '选哪个部署窗口？' + 'Q'.repeat(500) + ' QUESTION_TAIL';
  const r = normalizeDshQuestion({
    kind: 'question_request', request_id: 'q-long', session_id: 's1', timeout_ms: 20000, secret_token: 'sk-question-secret',
    questions: [
      { id: 'q1', header: '部署', question: longQuestion, detail: '需要避开流量高峰 DETAIL-TAIL', options: [{ label: '今晚', description: '影响小' }, { label: '明早' }] },
      { id: 'q2', question: '回滚到哪版？', options: [{ label: 'v1.2' }] },
    ],
  });
  assert.ok(r);
  assert.ok(r!.summary.length <= 400);
  assert.ok(r!.summary.startsWith('DSH 提问：'));
  assert.ok(r!.evidenceText!.includes('QUESTION_TAIL'));
  assert.ok(r!.evidenceText!.includes('DETAIL-TAIL'));
  assert.ok(r!.evidenceText!.includes('回滚到哪版？'));
  assert.ok(r!.evidenceText!.includes('今晚 — 影响小 | 明早'));
  assert.match(r!.evidenceText!, /\[部署\]/);
  assert.equal(JSON.stringify(r).includes('sk-question-secret'), false, 'payload secrets never enter the evidence text');
  const shortPlain = normalizeDshQuestion({ kind: 'question_request', request_id: 'q-short', questions: [{ id: 'q', question: '选哪个？' }] });
  assert.equal(shortPlain?.evidenceText, undefined, 'a single short plain question is not duplicated');
  const multiShort = normalizeDshQuestion({ kind: 'question_request', request_id: 'q-multi', questions: [{ id: 'q1', question: '选哪个？' }, { id: 'q2', question: '何时？' }] });
  assert.match(multiShort?.evidenceText ?? '', /何时？/, 'a second question dropped by the summary preview stays visible');
});

test('question evidenceText preserves multiSelect and complete option literals, including every question beyond 8', () => {
  const shortMulti = normalizeDshQuestion({ kind: 'question_request', request_id: 'q-short-multi', session_id: 's1', questions: [{ id: 'q', question: '选哪个？', multiSelect: true }] });
  assert.ok(shortMulti);
  assert.equal(shortMulti!.summary, 'DSH 提问：选哪个？', 'summary preview does not carry multiSelect');
  assert.equal(shortMulti!.evidenceText, 'DSH 提问：\n1. 选哪个？\n   multiSelect=true', 'single short multiSelect question still gets full visible evidence');
  const header = 'H'.repeat(130) + ' HEADER_TAIL';
  const question = 'Q'.repeat(450) + ' QUESTION_TAIL';
  const detail = 'D'.repeat(800) + ' DETAIL_TAIL';
  const label = 'L'.repeat(200) + ' LABEL_TAIL';
  const desc = 'E'.repeat(400) + ' DESC_TAIL';
  const long = normalizeDshQuestion({
    kind: 'question_request', request_id: 'q-full-visible', session_id: 's1', timeout_ms: 20000,
    questions: [{ id: 'q1', header, question, detail, options: [{ label, description: desc }, { label: 'B' }], multiSelect: true }],
  });
  assert.ok(long);
  assert.equal(long!.summary.length, 400);
  assert.ok(long!.evidenceText);
  for (const marker of ['HEADER_TAIL', 'QUESTION_TAIL', 'DETAIL_TAIL', 'LABEL_TAIL', 'DESC_TAIL', 'multiSelect=true']) {
    assert.ok(long!.evidenceText!.includes(marker), 'evidence keeps full literal: ' + marker);
  }
  const questions = Array.from({ length: 10 }, (_, i) => ({ id: 'q' + i, question: '问题 ' + i + (i === 9 ? ' TENTH_TAIL' : ''), ...(i === 9 ? { multiSelect: true } : {}) }));
  const many = normalizeDshQuestion({ kind: 'question_request', request_id: 'q-ten', session_id: 's1', questions });
  assert.ok(many);
  assert.equal(many!.summary, 'DSH 提问：问题 0（共 10 题）');
  assert.equal((many!.evidenceText!.match(/^\d+\. /gm) ?? []).length, 10, 'all 10 questions are in the evidence text');
  assert.ok(many!.evidenceText!.includes('TENTH_TAIL'));
  assert.ok(many!.evidenceText!.includes('multiSelect=true'));
});

test('DSH tool_call keeps only its bounded summary preview and never writes full raw arguments into evidenceText', () => {
  const args = '{"command":"echo secret"}' + 'X'.repeat(700) + 'RAW_TOOL_ARG_TAIL';
  const r = normalizeDshEvent({ kind: 'tool_call', session_id: 's1', turn: 1, tool: 'bash', arguments: args });
  assert.ok(r);
  assert.equal(r!.evidenceText, undefined, 'raw tool arguments never become complete evidenceText');
  assert.equal(r!.summary.length, 400, 'the existing approval summary stays a bounded preview');
  assert.equal(r!.summary, ('DSH 请求批准：bash ' + args).slice(0, 400), 'the summary is exactly the 400-char prefix of the composed preview');
  assert.ok(r!.summary.startsWith('DSH 请求批准：bash {"command":"echo secret"}'), 'the bounded preview still enters context and may contain an argument prefix');
  assert.equal(JSON.stringify(r).includes('RAW_TOOL_ARG_TAIL'), false, 'the full raw arguments tail is never stored in the request');
  assert.deepEqual(r!.sourceRef, { sessionId: 's1' });
});

test('DSH tool_call short arguments may appear complete in the bounded summary while evidenceText stays undefined', () => {
  const empty = normalizeDshEvent({ kind: 'tool_call', session_id: 's1', turn: 1, tool: 'bash', arguments: '{}' });
  assert.ok(empty);
  assert.equal(empty!.summary, 'DSH 请求批准：bash {}', 'short raw arguments can be visible in full inside the bounded summary');
  assert.equal(empty!.evidenceText, undefined, 'short raw arguments still never become evidenceText');
  const shortObject = normalizeDshEvent({ kind: 'tool_call', session_id: 's1', turn: 2, tool: 'read', arguments: { path: 'a.ts' } });
  assert.ok(shortObject);
  assert.equal(shortObject!.summary, 'DSH 请求批准：read {"path":"a.ts"}', 'a short object argument is fully present in the summary preview');
  assert.equal(shortObject!.evidenceText, undefined);
  assert.equal(JSON.stringify(shortObject).includes('"evidenceText"'), false, 'no evidenceText field is stored for tool_call');
});

test('turn_end keeps session/turn identity for DSH burst coalescing', () => {
  const r = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 2, reason: { kind: 'completed' }, text: 'done' });
  assert.deepEqual(r?.sourceRef, { sessionId: 's1', turn: 2, reasonKind: 'completed' });
  assert.equal(r?.id, 'dsh:s1:turn_end:2');
  assert.deepEqual(r?.evidenceRefs, ['dsh:s1:2']);
  assert.equal(r?.provenance, 'agent_output');
  assert.equal(r?.noMerge, undefined);
  const noTurn = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', reason: { kind: 'completed' }, text: 'x' });
  assert.deepEqual(noTurn?.sourceRef, { sessionId: 's1', reasonKind: 'completed' });
  const blocked = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 3, reason: { kind: 'blocked' }, text: 'need input' });
  assert.equal(blocked?.class, 'decide');
  assert.deepEqual(blocked?.sourceRef, { sessionId: 's1', turn: 3, reasonKind: 'blocked' });
});


test('detects profiles that registered the plugin', () => {
  const home = mkdtempSync(join(tmpdir(), 'hozo-dsh-'));
  try {
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true });
  writeFileSync(join(home, 'profiles', 'desktop', 'package.json'), JSON.stringify({ dependencies: { 'dsh-hozo-attention': 'link:../../plugins/dsh-hozo-attention' } }));
  assert.deepEqual(dshRegisteredProfiles(home), ['desktop']);
  assert.deepEqual(dshRegisteredProfiles(join(home, 'missing')), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
test('install and uninstall into temp DSH home', () => {
  const home = mkdtempSync(join(tmpdir(), 'hozo-dsh-'));
  try {
  const sourceDir = resolve('integrations/dsh-plugin');
  const installed = installDshPlugin({ confirm: true, home, sourceDir });
  assert.ok(existsSync(join(installed.target, 'package.json')));
  assert.ok(existsSync(join(installed.target, 'index.js')));
  assert.equal(dshPluginInstalled(home), true);
  assert.ok(existsSync(join(home, 'hozo-attention.json')));
  const removed = uninstallDshPlugin({ confirm: true, home });
  assert.equal(removed.removed, true);
  assert.equal(dshPluginInstalled(home), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
