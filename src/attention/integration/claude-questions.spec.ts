import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startAttentionDaemon } from '../transport/daemon.js';
import { CLAUDE_QUESTION_ANSWER_TTL_MS } from '../application/resolution-receipts.js';
import { Ledger } from '../infrastructure/ledger.js';
import type { LedgerEvent } from '../core/types.js';

const FRAME = [
  '# frame', '', '```yaml', 'domain: work', 'version: 1', 'status: active', 'todo: []',
  'never: ["never-match"]', 'goal:', '  - { id: g1, text: "claude questions", doneWhen: "ok" }',
  'outOfScope: []', 'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep, days: [all] }',
  'priorityRules: []', 'budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }', '```', '',
].join('\n');
interface TestDaemonConfig { intervalSeconds: number; excludeCwd: string[]; excludeSessionIds: string[]; prepareLlm: boolean; judgeLlm: boolean }
const BASE_CONFIG: TestDaemonConfig = { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false };
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const hookHeaders = { authorization: 'Bearer hook-token', 'content-type': 'application/json' };

function rawQuestions() {
  return [
    { question: 'Which mode?', header: 'Mode', multiSelect: false, options: [{ label: 'Fast', description: 'quick' }, { label: 'Safe', description: 'careful' }], unknown_question_field: 'DROP-UNKNOWN-QUESTION-FIELD' },
    { question: 'Which features?', header: 'Features', multiSelect: true, options: [{ label: 'Alpha' }, { label: 'Beta' }, { label: 'Gamma' }] },
  ];
}

function prePayload(overrides: Record<string, unknown> = {}) {
  return {
    hook_event_name: 'PreToolUse', session_id: 's-claude-q', tool_use_id: 'toolu_1', tool_name: 'AskUserQuestion',
    cwd: 'F:/proj', prompt_id: 'prompt-1',
    tool_input: {
      questions: rawQuestions(),
      answers: { 'Which mode?': 'PRE-FAKE-ANSWER-SECRET' },
      annotations: { secret: 'PRE-ANNOTATION-SECRET' },
      extra_tool_field: 'RAW-TOOL-INPUT-MARKER',
    },
    secret_payload_field: 'RAW-PAYLOAD-SECRET',
    ...overrides,
  };
}

async function setup(frameText: string = FRAME, config: TestDaemonConfig = BASE_CONFIG, sourceYaml = 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n', extra: any = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-questions-'));
  const framePath = join(dir, 'frame.md'); const ledgerPath = join(dir, 'ledger.jsonl'); const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, frameText); writeFileSync(sourcesPath, sourceYaml);
  const start = () => startAttentionDaemon({
    token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config, uiPort: 0, ...extra,
  });
  const daemon = await start();
  assert.ok(daemon.ui);
  const html = await (await fetch(daemon.ui!.url)).text();
  const m = /<meta name="hozo-token" content="([^"]+)">/.exec(html); assert.ok(m);
  return { dir, daemon, ledgerPath, token: m![1], ui: daemon.ui!.url, hookUrl: daemon.handle.url, framePath, sourcesPath, start };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, what: string): Promise<T> {
  for (let i = 0; i < 200; i++) { const v = await fn(); if (v) return v; await delay(20); }
  throw new Error('timeout waiting for ' + what);
}

function resolutionsFor(ledgerPath: string, requestId: string) {
  return (new Ledger(ledgerPath).all() as LedgerEvent[])
    .filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === requestId)
    .map(e => e.resolution);
}

async function submitQuestion(s: Awaited<ReturnType<typeof setup>>, payload = prePayload(), answers: unknown = [
  { id: 'q1', selected: [], custom: 'CONFIDENTIAL-CUSTOM-ANSWER-XYZ' },
  { id: 'q2', selected: ['Alpha', 'Gamma'] },
]) {
  const pending = fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(payload) });
  const requestId = 'claude-question:' + payload.session_id + ':' + payload.tool_use_id;
  const item = await waitFor(async () => {
    const j: any = await (await fetch(s.ui + 'api/inbox')).json();
    return j.items.find((x: any) => x.id === requestId && x.pendingAction?.capability === 'claude.question');
  }, 'pending claude question ' + requestId);
  const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId, answers }) });
  assert.equal(res.status, 200, 'answers accepted');
  const resBody: any = await res.json();
  const hookRes = await pending;
  assert.equal(hookRes.status, 200);
  const body: any = await hookRes.json();
  return { pending, requestId, item, resBody, body };
}

async function withClampedLongTimers<T>(clampMs: number, fn: () => Promise<T>): Promise<T> {
  const realSetTimeout = globalThis.setTimeout;
  (globalThis as any).setTimeout = (handler: any, delay?: number, ...args: any[]) => realSetTimeout(handler, typeof delay === 'number' && delay >= 400_000 ? clampMs : delay, ...args);
  try { return await fn(); } finally { globalThis.setTimeout = realSetTimeout; }
}

test('Claude PreToolUse AskUserQuestion blocks until /api/resolution answers, returns the exact allow + updatedInput shape, and keeps the ledger answer-free', async () => {
  const s = await setup();
  try {
    const payload = prePayload();
    const pending = fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(payload) });
    const requestId = 'claude-question:s-claude-q:toolu_1';
    const item = await waitFor(async () => {
      const j: any = await (await fetch(s.ui + 'api/inbox')).json();
      return j.items.find((x: any) => x.id === requestId && x.pendingAction);
    }, 'pending claude question');
    assert.equal(item.pendingAction.capability, 'claude.question');
    assert.equal(item.pendingAction.options, undefined, 'question view has no approval verbs/options');
    assert.deepEqual(item.pendingAction.questions, [
      { id: 'q1', question: 'Which mode?', header: 'Mode', options: [{ label: 'Fast', description: 'quick' }, { label: 'Safe', description: 'careful' }] },
      { id: 'q2', question: 'Which features?', header: 'Features', multiSelect: true, options: [{ label: 'Alpha' }, { label: 'Beta' }, { label: 'Gamma' }] },
    ]);
    assert.equal(item.request.sourceRef.hookEventName, 'PreToolUse');
    assert.equal(item.request.sourceRef.toolUseId, 'toolu_1');
    assert.equal(item.request.sourceRef.toolName, 'AskUserQuestion');
    assert.equal(item.request.noMerge, true);
    assert.equal(item.request.class, 'decide'); assert.equal(item.request.kind, 'decision'); assert.equal(item.request.priority, 2);
    assert.equal(item.request.summary, 'Claude 提问：Which mode?（共 2 题）');
    assert.match(item.request.evidenceText, /\[Mode\] Which mode\?/);
    assert.match(item.request.evidenceText, /Fast — quick/);
    assert.match(item.request.evidenceText, /multiSelect=true/);
    let settled = false; void pending.then(() => { settled = true; });
    await delay(120);
    assert.equal(settled, false, 'PreToolUse hook must stay blocked until the user answers');
    const serializedBefore = JSON.stringify(new Ledger(s.ledgerPath).all());
    for (const needle of ['CONFIDENTIAL-CUSTOM-ANSWER-XYZ', 'PRE-FAKE-ANSWER-SECRET', 'PRE-ANNOTATION-SECRET', 'RAW-TOOL-INPUT-MARKER', 'RAW-PAYLOAD-SECRET', 'DROP-UNKNOWN-QUESTION-FIELD', 'unknown_question_field']) {
      assert.equal(serializedBefore.includes(needle), false, 'ledger must not contain ' + needle);
    }
    // Invalid batches are rejected by the shared complete-batch validation and leave the question pending.
    const bad = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId, answers: [{ id: 'q1', selected: ['Fast', 'Safe'] }, { id: 'q2', selected: ['Alpha'] }] }) });
    assert.equal(bad.status, 400);
    const verbOnly = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId, verb: 'allow_once' }) });
    assert.equal(verbOnly.status, 400, 'approval verbs never resolve a question');
    assert.equal(resolutionsFor(s.ledgerPath, requestId).length, 0);
    assert.equal(settled, false, 'invalid answers must not release the blocked hook');
    const answers = [
      { id: 'q1', selected: [], custom: 'CONFIDENTIAL-CUSTOM-ANSWER-XYZ' },
      { id: 'q2', selected: ['Alpha', 'Gamma'] },
    ];
    const ok = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId, answers }) });
    assert.equal(ok.status, 200);
    const okBody: any = await ok.json();
    assert.equal(okBody.outcome, 'answered');
    assert.deepEqual(okBody.answers, answers);
    const hookRes = await pending;
    assert.equal(hookRes.status, 200);
    const body: any = await hookRes.json();
    const expectedAnswers = { 'Which mode?': 'CONFIDENTIAL-CUSTOM-ANSWER-XYZ', 'Which features?': 'Alpha, Gamma' };
    assert.deepEqual(Object.keys(body), ['hookSpecificOutput']);
    assert.deepEqual(body.hookSpecificOutput, {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput: { ...payload.tool_input, answers: expectedAnswers },
    });
    assert.deepEqual(body.hookSpecificOutput.updatedInput.questions, rawQuestions(), 'original questions (including unknown fields) are preserved verbatim in updatedInput');
    assert.equal(JSON.stringify(body).includes('__hozoAfterDelivered'), false);
    assert.equal(JSON.stringify(body).includes('CONFIDENTIAL-CUSTOM-ANSWER-XYZ'), true, 'the answer exists only in the in-memory HTTP response');
    // After the HTTP response is written the resolution is still submitted, never succeeded.
    await delay(60);
    let rs = resolutionsFor(s.ledgerPath, requestId);
    assert.deepEqual(rs.map(r => r.status), ['submitted']);
    const submitted = rs[0];
    assert.equal(submitted.capability, 'claude.question');
    assert.equal(submitted.verb, 'answer'); assert.equal(submitted.by, 'user');
    assert.equal(submitted.idempotencyKey, requestId + ':answer:1');
    assert.equal(submitted.settledAt, undefined);
    assert.equal(submitted.receipt, undefined, 'no receipt before source tool execution evidence');
    assert.deepEqual(submitted.choice, { questionCount: 2, customCount: 1, choiceDiffered: true });
    assert.equal(JSON.stringify(submitted).includes('CONFIDENTIAL-CUSTOM-ANSWER-XYZ'), false);
    assert.equal(JSON.stringify(submitted).includes('selected'), false);
    assert.equal(JSON.stringify(submitted).includes('"custom"'), false);
    // PostToolUse with the same session_id + tool_use_id and exactly matching answers is the only upgrade.
    const post = {
      hook_event_name: 'PostToolUse', session_id: 's-claude-q', tool_use_id: 'toolu_1', tool_name: 'AskUserQuestion',
      tool_input: payload.tool_input,
      tool_response: { questions: rawQuestions(), answers: expectedAnswers, annotations: { secret: 'POST-ANNOTATION-SECRET' } },
    };
    const postRes = await fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(post) });
    assert.equal(postRes.status, 200);
    await waitFor(async () => { const list = resolutionsFor(s.ledgerPath, requestId); return list.some(r => r.status === 'succeeded') ? list : undefined; }, 'tool_executed resolution');
    rs = resolutionsFor(s.ledgerPath, requestId);
    assert.deepEqual(rs.map(r => r.status), ['submitted', 'succeeded']);
    const succeeded = rs[1];
    assert.equal(succeeded.id, submitted.id);
    assert.equal(succeeded.capability, 'claude.question');
    assert.equal(succeeded.verb, 'answer'); assert.equal(succeeded.by, 'user');
    assert.equal(succeeded.receipt?.source, 'claude');
    assert.equal(succeeded.receipt?.outcome, 'tool_executed');
    assert.match(succeeded.receipt?.detail ?? '', /PostToolUse/);
    assert.match(succeeded.receipt?.detail ?? '', /not an approval ack/i);
    assert.ok(succeeded.settledAt);
    assert.deepEqual(succeeded.choice, submitted.choice);
    const all = new Ledger(s.ledgerPath).all() as LedgerEvent[];
    assert.equal(all.filter(e => e.kind === 'request_received').length, 1, 'PostToolUse never creates a new attention request');
    assert.equal(all.filter(e => e.kind === 'request_received' && e.request.id === requestId).length, 1);
    const serializedAfter = JSON.stringify(all);
    for (const needle of ['CONFIDENTIAL-CUSTOM-ANSWER-XYZ', 'PRE-FAKE-ANSWER-SECRET', 'PRE-ANNOTATION-SECRET', 'POST-ANNOTATION-SECRET', 'RAW-TOOL-INPUT-MARKER', 'RAW-PAYLOAD-SECRET', 'DROP-UNKNOWN-QUESTION-FIELD', 'unknown_question_field']) {
      assert.equal(serializedAfter.includes(needle), false, 'ledger must not contain ' + needle);
    }
    // A duplicate PostToolUse is a no-op (evidence already consumed).
    await fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(post) });
    await delay(80);
    assert.deepEqual(resolutionsFor(s.ledgerPath, requestId).map(r => r.status), ['submitted', 'succeeded']);
    const status: any = await (await fetch(s.ui + 'api/status')).json();
    const surfaceItem = status.surface.groups.flatMap((g: any) => g.items).find((x: any) => x.id === requestId);
    assert.ok(surfaceItem, 'resolved question appears in the normal closed surface');
    assert.equal(surfaceItem.lastResolution?.receipt?.outcome, 'tool_executed');
    assert.equal(surfaceItem.bucket, 'closed');
    assert.equal(surfaceItem.closedKind, 'resolved');
  } finally { await s.daemon.close(); rmSync(s.dir, { recursive: true, force: true }); }
});

test('Claude PostToolUse never upgrades mismatching tool_use_id/session/answers or missing tool_response', async () => {
  const s = await setup();
  try {
    const answers = [{ id: 'q1', selected: ['Safe'] }, { id: 'q2', selected: ['Beta'] }];
    const cases: Array<{ tag: string; post: (base: any, sent: Record<string, string>) => any; sent: Record<string, string> }> = [
      { tag: 'wrong-answers', sent: { 'Which mode?': 'Safe', 'Which features?': 'Beta' }, post: (base, sent) => ({ ...base, tool_response: { answers: { ...sent, 'Which mode?': 'Fast' } } }) },
      { tag: 'wrong-tool-use', sent: { 'Which mode?': 'Safe', 'Which features?': 'Beta' }, post: (base, sent) => ({ ...base, tool_use_id: 'toolu_other', tool_response: { answers: sent } }) },
      { tag: 'wrong-session', sent: { 'Which mode?': 'Safe', 'Which features?': 'Beta' }, post: (base, sent) => ({ ...base, session_id: 's-other', tool_response: { answers: sent } }) },
      { tag: 'missing-tool-response', sent: { 'Which mode?': 'Safe', 'Which features?': 'Beta' }, post: (base) => ({ hook_event_name: 'PostToolUse', session_id: base.session_id, tool_use_id: base.tool_use_id, tool_name: 'AskUserQuestion' }) },
      { tag: 'missing-answers', sent: { 'Which mode?': 'Safe', 'Which features?': 'Beta' }, post: (base) => ({ ...base, tool_response: {} }) },
      { tag: 'extra-answer-key', sent: { 'Which mode?': 'Safe', 'Which features?': 'Beta' }, post: (base, sent) => ({ ...base, tool_response: { answers: { ...sent, Extra: 'x' } } }) },
    ];
    for (const c of cases) {
      const toolUseId = 'toolu_' + c.tag;
      const payload = prePayload({ tool_use_id: toolUseId, session_id: 's-claude-q' });
      const pending = fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(payload) });
      const requestId = 'claude-question:s-claude-q:' + toolUseId;
      await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === requestId && x.pendingAction); }, 'pending ' + c.tag);
      const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId, answers }) });
      assert.equal(res.status, 200);
      const hookRes = await pending; assert.equal(hookRes.status, 200);
      const sent = (await hookRes.json() as any).hookSpecificOutput.updatedInput.answers as Record<string, string>;
      assert.deepEqual(sent, c.sent);
      const base = { hook_event_name: 'PostToolUse', session_id: 's-claude-q', tool_use_id: toolUseId, tool_name: 'AskUserQuestion', tool_response: { answers: sent } };
      const postRes = await fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(c.post(base, sent)) });
      assert.equal(postRes.status, 200);
      await delay(50);
      assert.deepEqual(resolutionsFor(s.ledgerPath, requestId).map(r => r.status), ['submitted'], c.tag + ' must not upgrade');
      assert.equal(resolutionsFor(s.ledgerPath, requestId).some(r => r.status === 'succeeded' || r.receipt), false, c.tag);
    }
  } finally { await s.daemon.close(); rmSync(s.dir, { recursive: true, force: true }); }
});

test('Claude question timeout/cancel/abort return no decision and record returned_to_source/cancelled honestly', async () => {
  const s = await setup();
  try {
    // Early fallback before the 600s hook deadline: {} and returned_to_source.
    const started = Date.now();
    const timedOut = await withClampedLongTimers(140, () => fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(prePayload({ tool_use_id: 'toolu_timeout' })) }));
    const elapsed = Date.now() - started;
    assert.equal(timedOut.status, 200);
    assert.deepEqual(await timedOut.json(), {}, 'early fallback returns no hook decision');
    assert.ok(elapsed < 5000, 'fallback uses the server timer: ' + elapsed + 'ms');
    const timeoutId = 'claude-question:s-claude-q:toolu_timeout';
    await waitFor(async () => resolutionsFor(s.ledgerPath, timeoutId).some(r => r.status === 'returned_to_source') || undefined, 'returned_to_source resolution');
    let rs = resolutionsFor(s.ledgerPath, timeoutId);
    assert.deepEqual(rs.map(r => r.status), ['returned_to_source']);
    assert.equal(rs[0].capability, 'claude.question');
    assert.equal(rs[0].verb, undefined); assert.equal(rs[0].by, undefined);
    assert.equal(rs[0].receipt, undefined);
    assert.equal(rs.some(r => r.status === 'timeout' || r.status === 'succeeded' || r.status === 'submitted'), false);
    // Client abort cancels the pending lease and never records submitted/succeeded.
    const ac = new AbortController();
    const abortedId = 'claude-question:s-claude-q:toolu_abort';
    const abortedReq = fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(prePayload({ tool_use_id: 'toolu_abort' })), signal: ac.signal }).catch(() => null);
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === abortedId && x.pendingAction); }, 'pending before abort');
    ac.abort();
    await abortedReq;
    await waitFor(async () => resolutionsFor(s.ledgerPath, abortedId).some(r => r.status === 'cancelled') || undefined, 'cancelled resolution');
    rs = resolutionsFor(s.ledgerPath, abortedId);
    assert.deepEqual(rs.map(r => r.status), ['cancelled']);
    assert.equal(rs[0].verb, undefined); assert.equal(rs[0].by, undefined); assert.equal(rs[0].receipt, undefined);
    await delay(60);
    const inbox: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal((inbox.items || []).some((x: any) => x.id === abortedId && x.pendingAction), false, 'abort clears the pending question');
    assert.equal(resolutionsFor(s.ledgerPath, abortedId).some(r => r.status === 'submitted' || r.status === 'succeeded'), false);
  } finally { await s.daemon.close(); rmSync(s.dir, { recursive: true, force: true }); }
});

test('Claude question hook fails closed without decision for unready/disabled/excluded/invalid payloads and PermissionRequest AskUserQuestion is never claimed', async () => {
  const s = await setup();
  try {
    // Non-AskUserQuestion PreToolUse/PostToolUse and invalid AskUserQuestion payloads return no decision and write nothing.
    const invalidPayloads: Array<Record<string, unknown>> = [
      { hook_event_name: 'PreToolUse', session_id: 's1', tool_use_id: 't1', tool_name: 'Bash', tool_input: { command: 'ls' } },
      { hook_event_name: 'PostToolUse', session_id: 's1', tool_use_id: 't1', tool_name: 'Bash', tool_input: {}, tool_response: {} },
      { hook_event_name: 'PostToolUse', session_id: 's1', tool_use_id: 't1', tool_name: 'AskUserQuestion', tool_response: { answers: {} } },
      { hook_event_name: 'PostToolUse', session_id: 's1', tool_use_id: 'no-pending', tool_name: 'AskUserQuestion', tool_response: { answers: { Q: 'A' } } },
      prePayload({ tool_use_id: undefined }),
      prePayload({ session_id: undefined }),
      prePayload({ tool_input: { questions: [rawQuestions()[0], rawQuestions()[0]] } }),
      prePayload({ tool_input: { questions: [{ question: 'Q?', options: [] }] } }),
    ];
    for (const p of invalidPayloads) {
      const res = await fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(p) });
      assert.equal(res.status, 200);
      const body: any = await res.json();
      assert.deepEqual(body, {}, 'no-decision paths return the explicit empty object, not {ok:true}');
    }
    // PermissionRequest AskUserQuestion (native fallback path) must never be claimed, carded, waited on, or approved.
    const started = Date.now();
    const permission = await fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 's-perm-ask', tool_name: 'AskUserQuestion', tool_input: { questions: rawQuestions() } }) });
    assert.equal(permission.status, 200);
    const permissionBody: any = await permission.json();
    assert.ok(Date.now() - started < 5000, 'PermissionRequest AskUserQuestion must not block');
    assert.deepEqual(permissionBody, {}, 'PermissionRequest AskUserQuestion returns the explicit empty no-decision object');
    assert.equal(new Ledger(s.ledgerPath).all().length, 0, 'invalid/non-question payloads and PermissionRequest AskUserQuestion write no ledger records');
    const inbox: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal((inbox.items || []).some((x: any) => x.pendingAction), false, 'no pending card is created');
    // Excluded cwd/source disabled leave the hook to the native flow with no records.
    const excluded = await setup(FRAME, { ...BASE_CONFIG, excludeCwd: ['F:/proj'] });
    try {
      const res = await fetch(excluded.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(prePayload()) });
      assert.equal(res.status, 200); assert.deepEqual(await res.json(), {});
      assert.equal(new Ledger(excluded.ledgerPath).all().length, 0);
    } finally { await excluded.daemon.close(); rmSync(excluded.dir, { recursive: true, force: true }); }
    const disabled = await setup(FRAME, BASE_CONFIG, 'version: 1\nsources:\n  claude:\n    enabled: false\n    paths: []\n');
    try {
      const res = await fetch(disabled.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(prePayload()) });
      assert.equal(res.status, 200); assert.deepEqual(await res.json(), {});
      assert.equal(new Ledger(disabled.ledgerPath).all().length, 0);
    } finally { await disabled.daemon.close(); rmSync(disabled.dir, { recursive: true, force: true }); }
    // Unreadable Frame: Hozo not ready -> fast native fallback with no record.
    const unready = await setup('# frame\n```yaml\n[unterminated\n');
    try {
      const res = await withClampedLongTimers(5000, () => fetch(unready.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(prePayload()) }));
      assert.equal(res.status, 200); assert.deepEqual(await res.json(), {});
      assert.equal(new Ledger(unready.ledgerPath).all().length, 0);
      const ui: any = await (await fetch(unready.ui + 'api/inbox')).json();
      assert.equal((ui.items || []).some((x: any) => x.pendingAction), false);
    } finally { await unready.daemon.close(); rmSync(unready.dir, { recursive: true, force: true }); }
  } finally { await s.daemon.close(); rmSync(s.dir, { recursive: true, force: true }); }
});

test('Claude question answer mapping is lost across daemon restart: matching PostToolUse cannot upgrade submitted', async () => {
  const s = await setup();
  let second: Awaited<ReturnType<typeof s.start>> | undefined;
  try {
    const { requestId, body } = await submitQuestion(s);
    const sentAnswers = body.hookSpecificOutput.updatedInput.answers;
    assert.deepEqual(sentAnswers, { 'Which mode?': 'CONFIDENTIAL-CUSTOM-ANSWER-XYZ', 'Which features?': 'Alpha, Gamma' });
    assert.deepEqual(resolutionsFor(s.ledgerPath, requestId).map(r => r.status), ['submitted']);
    await s.daemon.close();
    second = await s.start();
    assert.ok(second);
    assert.ok(second!.ui);
    const post = { hook_event_name: 'PostToolUse', session_id: 's-claude-q', tool_use_id: 'toolu_1', tool_name: 'AskUserQuestion', tool_response: { questions: rawQuestions(), answers: sentAnswers } };
    const res = await fetch(second!.handle.url, { method: 'POST', headers: hookHeaders, body: JSON.stringify(post) });
    assert.equal(res.status, 200);
    await delay(120);
    assert.deepEqual(resolutionsFor(s.ledgerPath, requestId).map(r => r.status), ['submitted', 'timeout'], 'restart loses the in-memory answer mapping; startup recovery marks the submitted answer timeout/unconfirmed');
    const latestQ = resolutionsFor(s.ledgerPath, requestId).at(-1) as any;
    assert.equal(latestQ.unconfirmedAfterRestart, true, 'terminal-unconfirmed restart marker');
    assert.equal(latestQ.verb, 'answer', 'the user decision is preserved, not invented or upgraded');
    assert.equal(latestQ.by, 'user');
    assert.equal(resolutionsFor(s.ledgerPath, requestId).some(r => r.status === 'succeeded' || r.receipt), false);
  } finally {
    try { await second?.close(); } catch {}
    try { await s.daemon.close(); } catch {}
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('Claude PreToolUse question never auto-answers from actionGrants; actionGrants answer never resolves it', async () => {
  const grantFrame = FRAME.replace('priorityRules: []', [
    'priorityRules: []',
    'autonomy:',
    '  level: 3',
    '  actionGrants:',
    '    - { capability: claude.question, verb: answer }',
    '    - { capability: dsh.question, verb: answer }',
  ].join('\n'));
  const s = await setup(grantFrame);
  try {
    const payload = prePayload({ tool_use_id: 'toolu_grant' });
    const pending = fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(payload) });
    const requestId = 'claude-question:s-claude-q:toolu_grant';
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === requestId && x.pendingAction); }, 'grant pending question');
    await delay(150);
    assert.equal(resolutionsFor(s.ledgerPath, requestId).length, 0, 'actionGrants must not auto-answer Claude questions');
    assert.ok(item.pendingAction);
    const answers = [{ id: 'q1', selected: ['Fast'] }, { id: 'q2', selected: ['Alpha'] }];
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId, answers }) });
    assert.equal(res.status, 200);
    const body: any = await (await pending).json();
    assert.deepEqual(body.hookSpecificOutput.updatedInput.answers, { 'Which mode?': 'Fast', 'Which features?': 'Alpha' });
    const rs = resolutionsFor(s.ledgerPath, requestId);
    assert.equal(rs.some(r => r.by === 'a_attn' || r.authorization), false);
  } finally { await s.daemon.close(); rmSync(s.dir, { recursive: true, force: true }); }
});

const CLAUDE_SOURCE_YAML = 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n';

test('Claude question evidence window: active answer map skips the 30s sweep, so matching PostToolUse at t+31s still upgrades', async () => {
  const baseNow = Date.now();
  let fakeNow = baseNow;
  const s = await setup(FRAME, BASE_CONFIG, CLAUDE_SOURCE_YAML, { nowMs: () => fakeNow, tickIntervalMs: 25 });
  try {
    const { requestId, body } = await submitQuestion(s);
    const sentAnswers = body.hookSpecificOutput.updatedInput.answers;
    assert.deepEqual(resolutionsFor(s.ledgerPath, requestId).map(r => r.status), ['submitted']);
    // t+31s is past the generic 30s resolution sweep but well inside the 5-minute answer-evidence window.
    fakeNow = baseNow + 31_000;
    await delay(120);
    assert.deepEqual(resolutionsFor(s.ledgerPath, requestId).map(r => r.status), ['submitted'], 'active Claude answer mapping is skipped by the sweep');
    const post = { hook_event_name: 'PostToolUse', session_id: 's-claude-q', tool_use_id: 'toolu_1', tool_name: 'AskUserQuestion', tool_response: { questions: rawQuestions(), answers: sentAnswers } };
    const res = await fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(post) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {});
    await waitFor(async () => resolutionsFor(s.ledgerPath, requestId).some(r => r.status === 'succeeded') || undefined, 'succeeded at t+31s');
    const rs = resolutionsFor(s.ledgerPath, requestId);
    assert.deepEqual(rs.map(r => r.status), ['submitted', 'succeeded']);
    assert.equal(rs[1].receipt?.outcome, 'tool_executed');
  } finally { await s.daemon.close(); rmSync(s.dir, { recursive: true, force: true }); }
});

test('Claude question evidence window: after the 5-minute TTL prunes the map the sweep times out submitted and late matching PostToolUse never upgrades', async () => {
  const baseNow = Date.now();
  let fakeNow = baseNow;
  const s = await setup(FRAME, BASE_CONFIG, CLAUDE_SOURCE_YAML, { nowMs: () => fakeNow, tickIntervalMs: 25 });
  try {
    const { requestId, body } = await submitQuestion(s);
    const sentAnswers = body.hookSpecificOutput.updatedInput.answers;
    assert.deepEqual(resolutionsFor(s.ledgerPath, requestId).map(r => r.status), ['submitted']);
    fakeNow = baseNow + CLAUDE_QUESTION_ANSWER_TTL_MS + 5_000;
    await waitFor(async () => resolutionsFor(s.ledgerPath, requestId).some(r => r.status === 'timeout') || undefined, 'timeout after TTL cleanup');
    let rs = resolutionsFor(s.ledgerPath, requestId);
    assert.deepEqual(rs.map(r => r.status), ['submitted', 'timeout']);
    assert.equal(rs[1].receipt, undefined, 'timeout never fabricates a tool_executed receipt');
    const post = { hook_event_name: 'PostToolUse', session_id: 's-claude-q', tool_use_id: 'toolu_1', tool_name: 'AskUserQuestion', tool_response: { questions: rawQuestions(), answers: sentAnswers } };
    const res = await fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(post) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {});
    await delay(100);
    rs = resolutionsFor(s.ledgerPath, requestId);
    assert.deepEqual(rs.map(r => r.status), ['submitted', 'timeout'], 'late evidence after TTL never upgrades');
    assert.equal(rs.some(r => r.status === 'succeeded' || r.receipt), false);
  } finally { await s.daemon.close(); rmSync(s.dir, { recursive: true, force: true }); }
});

test('Claude question duplicate PreToolUse waits on the same pending gate, returns the same answers and writes no second ledger record', async () => {
  const s = await setup();
  try {
    const payload = prePayload();
    const first = fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(payload) });
    const requestId = 'claude-question:s-claude-q:toolu_1';
    await waitFor(async () => {
      const j: any = await (await fetch(s.ui + 'api/inbox')).json();
      return j.items.find((x: any) => x.id === requestId && x.pendingAction?.capability === 'claude.question');
    }, 'pending claude question');
    // Duplicate delivery while the first hook request is still pending.
    const second = fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(payload) });
    const early = await Promise.race([second.then(() => 'resolved'), delay(180).then(() => 'pending')]);
    assert.equal(early, 'pending', 'a duplicate waits on the same gate instead of immediately returning {}');
    const inbox: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal(inbox.items.filter((x: any) => x.id === requestId).length, 1, 'duplicate creates no second card');
    assert.equal(resolutionsFor(s.ledgerPath, requestId).length, 0, 'no ledger record while undecided');
    const res = await fetch(s.ui + 'api/resolution', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token },
      body: JSON.stringify({ requestId, answers: [{ id: 'q1', selected: [], custom: 'DUP-CUSTOM-XYZ' }, { id: 'q2', selected: ['Alpha', 'Gamma'] }] }),
    });
    assert.equal(res.status, 200);
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const b1: any = await r1.json();
    const b2: any = await r2.json();
    assert.equal(b1.hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(b2.hookSpecificOutput.permissionDecision, 'allow');
    assert.deepEqual(b2.hookSpecificOutput.updatedInput.answers, b1.hookSpecificOutput.updatedInput.answers, 'both deliveries get the same answers');
    assert.equal(b2.hookSpecificOutput.updatedInput.answers['Which mode?'], 'DUP-CUSTOM-XYZ');
    assert.deepEqual(resolutionsFor(s.ledgerPath, requestId).map(r => r.status), ['submitted'], 'the duplicate writes no second resolution');
    // The single original submitted record still upgrades once from matching PostToolUse evidence.
    const post = { hook_event_name: 'PostToolUse', session_id: 's-claude-q', tool_use_id: 'toolu_1', tool_name: 'AskUserQuestion', tool_response: { questions: rawQuestions(), answers: b1.hookSpecificOutput.updatedInput.answers } };
    const postRes = await fetch(s.hookUrl, { method: 'POST', headers: hookHeaders, body: JSON.stringify(post) });
    assert.equal(postRes.status, 200);
    await waitFor(async () => resolutionsFor(s.ledgerPath, requestId).some(r => r.status === 'succeeded') || undefined, 'tool_executed evidence');
    const rs = resolutionsFor(s.ledgerPath, requestId);
    assert.deepEqual(rs.map(r => r.status), ['submitted', 'succeeded']);
    assert.equal(rs[1].receipt?.outcome, 'tool_executed');
  } finally { await s.daemon.close(); rmSync(s.dir, { recursive: true, force: true }); }
});
