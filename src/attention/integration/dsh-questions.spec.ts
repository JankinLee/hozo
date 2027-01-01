import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startAttentionDaemon } from '../transport/daemon.js';
import { Ledger } from '../infrastructure/ledger.js';
import { deriveMemories } from '../application/autonomy-memory.js';
import { normalizeDshQuestion, sanitizeDshQuestions } from '../adapters/integrations/dsh.js';
import type { LedgerEvent } from '../core/types.js';

const FRAME = [
  '# frame', '', '```yaml',
  'domain: work', 'version: 1', 'status: active', 'todo: []',
  'never: ["never-match"]',
  'goal:', '  - { id: g1, text: "dsh questions", doneWhen: "ok" }',
  'outOfScope: []',
  'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep, days: [all] }',
  'priorityRules: []',
  'budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }',
  '```', '',
].join('\n');

const config = { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false };
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function setup(dshEnabled = true, frameText = FRAME, extra: any = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dsh-questions-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, frameText);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  dsh:\n    enabled: ' + (dshEnabled ? 'true' : 'false') + '\n');
  const daemon = await startAttentionDaemon({
    token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config, uiPort: 0, ...extra,
  });
  assert.ok(daemon.ui, 'ui server should start on uiPort=0');
  const html = await (await fetch(daemon.ui!.url)).text();
  const m = /<meta name="hozo-token" content="([^"]+)">/.exec(html);
  assert.ok(m, 'ui token should be embedded');
  return { dir, daemon, ledgerPath, token: m![1], ui: daemon.ui!.url, questionUrl: daemon.handle.url.replace('/hook/claude', '/hook/dsh/question') };
}

function questionsFixture() {
  return [
    { id: 'choice', header: 'Pick one', question: 'Which mode?', options: [{ label: 'Fast', description: 'quick' }, { label: 'Safe', description: 'careful' }] },
    { id: 'override', header: 'Override', question: 'Or type your own?', options: [{ label: 'Default' }] },
    { id: 'multi', header: 'Multi', question: 'Which features?', multiSelect: true, options: [{ label: 'Alpha' }, { label: 'Beta' }, { label: 'Gamma' }] },
    { id: 'free', header: 'Free', question: 'Anything else?', detail: 'Line one\nLine two' },
  ];
}

function questionPayload(id: string, questions: any[] = questionsFixture(), extra: Record<string, unknown> = {}) {
  return { kind: 'question_request', request_id: id, session_id: 's1', cwd: 'F:/proj', agent_id: 'a1', timeout_ms: 20000, questions, ...extra };
}

function pluginRequest(questions: any[] = questionsFixture(), signal: AbortSignal = new AbortController().signal) {
  return {
    questions,
    agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } },
    signal,
    // DSH 0.4 marks a blocking ask() with a Host deadline; timed asks use `wait` instead.
    timeout: { id: 'deadline-1' },
  };
}

function answer(id: string, selected: string[], custom?: string) {
  return { id, selected, ...(custom !== undefined ? { custom } : {}) };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, what: string): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const v = await fn();
    if (v) return v;
    await delay(20);
  }
  throw new Error('timeout waiting for ' + what);
}

function resolutionsFor(ledgerPath: string, requestId: string) {
  return new Ledger(ledgerPath).all()
    .filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === requestId)
    .map(e => e.resolution);
}

test('normalizeDshQuestion maps a question payload to a noMerge decide request with sanitized sourceRef', () => {
  const questions = [
    { id: 'q1', header: 'H', question: 'Which?', detail: 'D', options: [{ label: 'A', description: 'a' }, { label: 'B' }], multiSelect: true },
  ];
  const payload: Record<string, unknown> = {
    kind: 'question_request', request_id: 'q-1', session_id: 's1', cwd: 'F:/proj', agent_id: 'a1', timeout_ms: 12000,
    secret_token: 'sk-raw', questions: [{ ...questions[0], secret_field: 'do-not-keep' }],
  };
  const r = normalizeDshQuestion(payload);
  assert.ok(r);
  assert.equal(r.id, 'dsh:question:q-1');
  assert.equal(r.source, 'dsh');
  assert.equal(r.class, 'decide');
  assert.equal(r.priority, 2);
  assert.equal(r.noMerge, true);
  assert.equal(r.provenance, 'agent_request');
  assert.equal(r.sourceRef?.questionRequestId, 'q-1');
  assert.equal(r.sourceRef?.sessionId, 's1');
  assert.equal(r.sourceRef?.agentId, 'a1');
  assert.deepEqual(r.sourceRef?.questions, questions);
  assert.equal(JSON.stringify(r).includes('sk-raw'), false, 'raw payload secrets must not be stored');
  assert.equal(JSON.stringify(r).includes('do-not-keep'), false, 'unknown question fields must be stripped');
  assert.equal(r.deadline, undefined, 'DSH protocol timeout is not an attention deadline');
  const delta = Date.parse(String(r.sourceRef?.responseDeadline)) - Date.now();
  assert.ok(delta > 10000 && delta <= 12000, 'response lease reflects timeout_ms: ' + delta);
  const defaulted = normalizeDshQuestion({ ...payload, timeout_ms: undefined });
  assert.ok(defaulted);
  const dd = Date.parse(String(defaulted.sourceRef?.responseDeadline)) - Date.now();
  assert.ok(dd > 110000 && dd <= 120000, 'default response lease is ~120s: ' + dd);
  assert.equal(normalizeDshQuestion({ kind: 'question_request' }), null);
  assert.equal(normalizeDshQuestion({ ...payload, questions: [] }), null);
  assert.equal(normalizeDshQuestion({ ...payload, questions: [questions[0], questions[0]] }), null);
  assert.equal(normalizeDshQuestion({ ...payload, questions: [{ id: 'q', question: 'Q?', options: [{ label: 'A' }, { label: 'A' }] }] }), null);
  assert.equal(sanitizeDshQuestions([{ id: 'q', question: 'Q?', detail: 'd', options: [{ label: 'Yes' }, { label: 'No' }], intent: { kind: 'approval', approve: 'Yes', reject: 'No' } }]), null);
  assert.equal(sanitizeDshQuestions([{ id: 'q', question: 'Q?', detail: 'd', options: [{ label: 'Yes' }, { label: 'No' }], intent: { kind: 'plan-review', approve: 'Yes' } }]), null);
});

test('DSH blocking user-question roundtrip through plugin listener validates and returns answers', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const events: any[] = [];
    plugin.apply({ on: (name: string, fn: any, options: any) => events.push({ name, fn, options }) }, {
      pluginConfig: { questions: true, approvals: false, excludeCwd: [], excludeSessionIds: [] },
      hookConfig: { token: 'hook-token', dsh_question_url: s.questionUrl },
      timeoutMs: 20000,
    });
    const questionHandler = events.find(e => e.name === 'user-questions/request');
    assert.ok(questionHandler, 'user-questions/request listener registered');
    assert.deepEqual(questionHandler.options, { prepend: true });
    assert.ok(events.some(e => e.name === 'approval/request'), 'approval listener still registered');

    // A tool/call named ask_user_question must not produce the old generic card.
    const sessionEvent = events.find(e => e.name === 'session/event');
    assert.ok(sessionEvent);
    await sessionEvent.fn({ id: 's1', header: { cwd: 'F:/proj' } }, { type: 'tool/call', data: { name: 'ask_user_question', turn: 1, arguments: { questions: questionsFixture() } } });

    let nextCalled = 0;
    const pending = questionHandler.fn(pluginRequest(), async () => { nextCalled++; return 'next-called'; });

    const item = await waitFor(async () => {
      const j: any = await (await fetch(s.ui + 'api/inbox')).json();
      return j.items.find((x: any) => x.id.startsWith('dsh:question:'));
    }, 'pending dsh question item');
    assert.match(item.id, /^dsh:question:/);
    assert.equal(item.request.sourceRef.questionRequestId, item.id.slice('dsh:question:'.length));
    assert.deepEqual(item.request.sourceRef.questions, questionsFixture());
    assert.equal(item.pendingAction.capability, 'dsh.question');
    assert.equal(item.pendingAction.options, undefined, 'question view must not expose approval verbs');
    assert.deepEqual(item.pendingAction.questions, questionsFixture());
    const inbox: any = await (await fetch(s.ui + 'api/inbox')).json();
    const focus = inbox.surface.groups.find((g: any) => g.id === 'focus');
    assert.ok(focus.items.some((x: any) => x.id === item.id && x.pendingAction?.capability === 'dsh.question'), 'pending question promoted to focus');
    const statusRes = await fetch(s.ui + 'api/status');
    assert.equal(statusRes.status, 200, 'status payload tolerates a pending question view');

    const mockHeaders = { 'content-type': 'application/json', 'x-hozo-token': s.token };
    const post = (answers: unknown) => fetch(s.ui + 'api/resolution', { method: 'POST', headers: mockHeaders, body: JSON.stringify({ requestId: item.id, answers }) });
    const invalidAttempts: unknown[] = [
      [answer('choice', ['Fast']), answer('override', ['Default']), answer('multi', ['Alpha'])], // missing free
      [answer('choice', ['Fast']), answer('override', ['Default']), answer('choice', ['Fast']), answer('free', [], 'x')], // duplicate id
      [answer('choice', ['Fast']), answer('override', ['Default']), answer('nope', ['Alpha']), answer('free', [], 'x')], // unknown id
      [answer('choice', ['Missing']), answer('override', ['Default']), answer('multi', ['Alpha']), answer('free', [], 'x')], // label not offered
      [answer('choice', ['Fast', 'Safe']), answer('override', ['Default']), answer('multi', ['Alpha']), answer('free', [], 'x')], // single-select picks two
      [answer('choice', ['Fast'], 'custom'), answer('override', ['Default']), answer('multi', ['Alpha']), answer('free', [], 'x')], // single-select selected + custom
      [answer('choice', ['Fast']), answer('override', ['Default']), answer('multi', []), answer('free', [], 'x')], // unanswered multi
      [answer('choice', []), answer('override', ['Default']), answer('multi', ['Alpha']), answer('free', [], 'x')], // unanswered single
      [answer('choice', ['Fast']), answer('override', ['Default']), answer('multi', ['Alpha', 'Alpha']), answer('free', [], 'x')], // duplicate selected option
      [answer('choice', ['Fast']), answer('override', ['Default']), answer('multi', ['Alpha']), answer('free', [])], // free-text unanswered
      [{ id: 'choice', selected: 'Fast' }, answer('override', ['Default']), answer('multi', ['Alpha']), answer('free', [], 'x')], // wrong selected type
      { not: 'an array' },
    ];
    for (const attempt of invalidAttempts) {
      const bad = await post(attempt);
      assert.equal(bad.status, 400, 'expected 400 for ' + JSON.stringify(attempt));
    }
    const verbOnly = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: mockHeaders, body: JSON.stringify({ requestId: item.id, verb: 'allow_once' }) });
    assert.equal(verbOnly.status, 400, 'allow_once/reject verbs must not resolve a question');
    const both = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: mockHeaders, body: JSON.stringify({ requestId: item.id, verb: 'reject', answers: [] }) });
    assert.equal(both.status, 400);

    const stillPending: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.ok(stillPending.items.find((x: any) => x.id === item.id).pendingAction, 'invalid answers leave the question pending');
    assert.equal(resolutionsFor(s.ledgerPath, item.id).length, 0, 'invalid answers must not write a resolution');

    const valid = [
      answer('choice', ['Safe']),
      answer('override', [], '  My own  '),
      answer('multi', ['Alpha', 'Gamma'], 'supplement'),
      answer('free', [], 'extra note'),
    ];
    const okRes = await post(valid);
    assert.equal(okRes.status, 200);
    const okBody: any = await okRes.json();
    assert.equal(okBody.outcome, 'answered');
    const expected = [
      answer('choice', ['Safe']),
      answer('override', [], 'My own'),
      answer('multi', ['Alpha', 'Gamma'], 'supplement'),
      answer('free', [], 'extra note'),
    ];
    assert.deepEqual(okBody.answers, expected);
    assert.deepEqual(await pending, { answers: expected });
    assert.equal(nextCalled, 0, 'next() must not be called after an answer');

    await waitFor(async () => resolutionsFor(s.ledgerPath, item.id).some(r => r.status === 'succeeded') || undefined, 'succeeded resolution');
    const resolutions = resolutionsFor(s.ledgerPath, item.id);
    assert.deepEqual(resolutions.map(r => r.status), ['submitted', 'succeeded']);
    for (const r of resolutions) {
      assert.equal(r.capability, 'dsh.question');
      assert.equal(r.verb, 'answer');
      assert.equal(r.by, 'user');
      assert.equal(r.receipt?.outcome, 'answered');
      assert.equal(r.authorization, undefined);
    }
    assert.equal(resolutions[0].settledAt, undefined);
    assert.ok(resolutions[1].settledAt);
    assert.equal(resolutions[0].id, resolutions[1].id);

    const all = new Ledger(s.ledgerPath).all();
    const received = all.filter((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received');
    assert.equal(received.length, 1, 'no duplicate generic tool/call card');
    assert.equal(received[0].request.id, item.id);
    assert.equal(all.some(e => e.kind === 'request_received' && e.request.id.includes(':tool:')), false);
    assert.equal(all.filter(e => e.kind === 'merge').length, 0);

    const after: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal(after.items.some((x: any) => x.id === item.id), false, 'resolved item leaves the pending inbox');
    const again = await post(valid);
    assert.equal(again.status, 404);
  } finally { await s.daemon.close(); }
});

test('question opt-in is separate; excluded, timed, intent, offline and error asks call next without ingesting', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const good = { questions: true, approvals: true, excludeCwd: [], excludeSessionIds: [] };
    const hook = { token: 'hook-token', dsh_question_url: s.questionUrl };
    const next = async () => 'next-called';
    const base = pluginRequest();
    let nextCalls = 0;
    const countingNext = async () => { nextCalls++; return next(); };
    const call = (patch: any = {}, overrides: any = {}) => plugin.answerQuestion({ ...base, ...patch }, countingNext, { pluginConfig: good, hookConfig: hook, timeoutMs: 5000, ...overrides });

    assert.equal(await call({}, { pluginConfig: { ...good, questions: false, approvals: true } }), 'next-called', 'questions off');
    assert.equal(await call({}, { pluginConfig: { ...good, excludeSessionIds: ['s1'] } }), 'next-called', 'excluded session');
    assert.equal(await call({}, { pluginConfig: { ...good, excludeCwd: ['F:/proj'] } }), 'next-called', 'excluded cwd');
    assert.equal(await call({ wait: { callId: 'c1', timed: true }, timeout: undefined }), 'next-called', 'timed wait');
    assert.equal(await call({ wait: { callId: 'c1' }, timeout: undefined }), 'next-called', 'callId-keyed wait');
    assert.equal(await call({ agent: undefined }), 'next-called', 'no agent');
    assert.equal(await call({ agent: { id: 'a1' } }), 'next-called', 'no session');
    assert.equal(await call({ questions: [{ id: 'q1', question: 'Approve?', detail: 'x', options: [{ label: 'Yes' }, { label: 'No' }], intent: { kind: 'approval', approve: 'Yes', reject: 'No' } }] }), 'next-called', 'approval intent');
    assert.equal(await call({ questions: [{ id: 'q1', question: 'Plan?', detail: 'plan', options: [{ label: 'Approve' }, { label: 'Reject' }], intent: { kind: 'plan-review', approve: 'Approve' } }] }), 'next-called', 'plan-review intent');
    assert.equal(await call({ questions: [] }), 'next-called', 'empty questions');
    const ac = new AbortController(); ac.abort();
    assert.equal(await call({ signal: ac.signal }), 'next-called', 'already aborted');
    assert.equal(await call({}, { hookConfig: { token: 'hook-token' } }), 'next-called', 'missing endpoint');
    assert.equal(await call({}, { hookConfig: { token: 'wrong-token', dsh_question_url: s.questionUrl } }), 'next-called', 'unauthorized');
    assert.equal(await call({}, { hookConfig: { token: 'hook-token', dsh_question_url: 'http://127.0.0.1:1/nope' } }), 'next-called', 'offline');
    await delay(50);
    assert.ok(nextCalls >= 14);
    assert.equal(new Ledger(s.ledgerPath).all().length, 0, 'skipped asks must not be ingested');
  } finally { await s.daemon.close(); }
});

test('disabled dsh source: question hook is not handled and is not ingested', async () => {
  const s = await setup(false);
  try {
    const r = await fetch(s.questionUrl, {
      method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' },
      body: JSON.stringify(questionPayload('off-q', [{ id: 'q1', question: 'Pick?', options: [{ label: 'A' }] }])),
    });
    const body: any = await r.json();
    assert.equal(body.handled, false);
    assert.equal(new Ledger(s.ledgerPath).all().length, 0);
  } finally { await s.daemon.close(); }
});

test('question deadline early fallback returns to source: next() is called and ledger records returned_to_source without succeeded', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    let nextCalled = 0;
    const out = await plugin.answerQuestion(pluginRequest([{ id: 'q1', question: 'Pick?', options: [{ label: 'A' }] }]), async () => { nextCalled++; return 'next-called'; }, {
      pluginConfig: { questions: true, excludeCwd: [], excludeSessionIds: [] },
      hookConfig: { token: 'hook-token', dsh_question_url: s.questionUrl },
      timeoutMs: 120,
    });
    assert.equal(out, 'next-called');
    assert.equal(nextCalled, 1);
    const resolutions = await waitFor(async () => {
      const all = new Ledger(s.ledgerPath).all();
      const reqEv = all.find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.source === 'dsh');
      if (!reqEv) return undefined;
      const rs = resolutionsFor(s.ledgerPath, reqEv.request.id);
      return rs.some(r => r.status === 'returned_to_source') ? rs : undefined;
    }, 'returned_to_source resolution');
    assert.deepEqual(resolutions.map(r => r.status), ['returned_to_source']);
    assert.equal(resolutions[0].by, undefined);
    assert.equal(resolutions[0].verb, undefined);
    assert.equal(resolutions[0].capability, 'dsh.question');
    assert.equal(resolutions[0].receipt, undefined);
    assert.equal(resolutions[0].error, 'Hozo returned the source question before its deadline');
    assert.equal(resolutions.some(r => r.status === 'timeout' || r.status === 'succeeded' || r.status === 'submitted'), false, 'early fallback records no timeout or answer');
    await delay(40);
    assert.equal(new Ledger(s.ledgerPath).all().filter(e => e.kind === 'resolution').length, 1, 'no delayed false success');
    const inbox: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal(inbox.items.some((x: any) => x.pendingAction), false);
  } finally { await s.daemon.close(); }
});

test('question cancel/abort returns no answer, calls next and records cancelled without succeeded', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const ac = new AbortController();
    let nextCalled = 0;
    const req = pluginRequest([{ id: 'q1', question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }], ac.signal);
    const pending = plugin.answerQuestion(req, async () => { nextCalled++; return 'next-called'; }, {
      pluginConfig: { questions: true, excludeCwd: [], excludeSessionIds: [] },
      hookConfig: { token: 'hook-token', dsh_question_url: s.questionUrl },
      timeoutMs: 20000,
    });
    const item = await waitFor(async () => {
      const j: any = await (await fetch(s.ui + 'api/inbox')).json();
      return j.items.find((x: any) => x.id.startsWith('dsh:question:') && x.pendingAction);
    }, 'pending question before abort');
    ac.abort();
    assert.equal(await pending, 'next-called');
    assert.equal(nextCalled, 1);
    const cancelled = await waitFor(async () => resolutionsFor(s.ledgerPath, item.id).find(r => r.status === 'cancelled'), 'cancelled resolution');
    assert.equal(cancelled.by, undefined);
    assert.equal(cancelled.verb, undefined);
    assert.equal(cancelled.receipt?.outcome, 'cancelled');
    await delay(40);
    const resolutions = resolutionsFor(s.ledgerPath, item.id);
    assert.deepEqual(resolutions.map(r => r.status), ['cancelled']);
    assert.equal(resolutions.some(r => r.status === 'succeeded' || r.status === 'submitted'), false);
  } finally { await s.daemon.close(); }
});

test('actionGrants never auto-answer a question; a user answer still resolves it', async () => {
  const grantFrame = FRAME.replace('priorityRules: []', [
    'priorityRules: []',
    'autonomy:',
    '  level: 3',
    '  actionGrants:',
    '    - { capability: dsh.question, verb: answer }',
    '    - { capability: dsh.approval, verb: allow_once, toolNames: [bash] }',
  ].join('\n'));
  const s = await setup(true, grantFrame);
  try {
    const q = [{ id: 'q1', question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }];
    const pending = fetch(s.questionUrl, {
      method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' },
      body: JSON.stringify(questionPayload('grant-q', q, { timeout_ms: 5000 })),
    });
    const item = await waitFor(async () => {
      const j: any = await (await fetch(s.ui + 'api/inbox')).json();
      return j.items.find((x: any) => x.id === 'dsh:question:grant-q' && x.pendingAction);
    }, 'grant question pending');
    await delay(150);
    assert.equal(resolutionsFor(s.ledgerPath, item.id).length, 0, 'actionGrants must not auto-answer questions');
    const answers = [answer('q1', ['B'])];
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, answers }) });
    assert.equal(res.status, 200);
    const body: any = await (await pending).json();
    assert.equal(body.handled, true);
    assert.deepEqual(body.answers, answers);
    // Direct fetch bypasses the DSH plugin, so the source must explicitly ack the answer batch.
    assert.equal(resolutionsFor(s.ledgerPath, item.id).some(r => r.status === 'succeeded'), false);
    const ack = await fetch(s.questionUrl + '/ack', { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify({ resolutionId: body.resolutionId, outcome: 'answered' }) });
    assert.equal(ack.status, 200);
    const final = await waitFor(async () => { const rs = resolutionsFor(s.ledgerPath, item.id); return rs.some(r => r.status === 'succeeded') ? rs : undefined; }, 'succeeded after user answer under grant');
    assert.equal(final.some(r => r.by === 'a_attn'), false);
    assert.equal(final.every(r => r.authorization === undefined), true);
  } finally { await s.daemon.close(); }
});

test('UI serves accessible question form controls and the resolution API accepts form answers', async () => {
  const s = await setup();
  try {
    const page = await (await fetch(s.ui)).text();
    const script = /<script>([\s\S]*?)<\/script>/.exec(page)?.[1];
    assert.ok(script);
    new Function(script);
    assert.match(script, /dsh\.question/);
    assert.match(script, /function renderQuestionForm/);
    assert.match(script, /el\("fieldset"/);
    assert.match(script, /el\("legend"/);
    assert.match(script, /inp\.type=multi\?"checkbox":"radio"/);
    assert.match(script, /qoptdesc/);
    assert.match(script, /qcustom/);
    assert.match(script, /setAttribute\("role","alert"\)/);
    assert.match(script, /aria-invalid/);
    assert.match(script, /answers:answers/);
    assert.match(script, /var qscope=String\(item\.id\)\.replace/);
    assert.match(script, /inp\.id=name\+"-"\+oi/);
    assert.match(script, /api\/resolution/);
    assert.match(page, /\.qfield\{/);
    assert.match(page, /\.qoption input\[type=radio\]/);

    const q = [{ id: 'q1', header: 'Choose', question: 'Which?', detail: 'More context', options: [{ label: 'Yes', description: 'do it' }, { label: 'No' }] }];
    const pending = fetch(s.questionUrl, {
      method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' },
      body: JSON.stringify(questionPayload('ui-1', q, { timeout_ms: 5000 })),
    });
    const item = await waitFor(async () => {
      const j: any = await (await fetch(s.ui + 'api/inbox')).json();
      return j.items.find((x: any) => x.id === 'dsh:question:ui-1' && x.pendingAction);
    }, 'UI question item');
    assert.equal(item.pendingAction.capability, 'dsh.question');
    const clean = [{ id: 'q1', selected: ['Yes'] }];
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, answers: clean }) });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json() as any).answers, clean);
    assert.equal((await (await pending).json() as any).answers[0].selected[0], 'Yes');
  } finally { await s.daemon.close(); }
});

test('question endpoint falls back to dsh_approval_url and dsh_url when dsh_question_url is absent', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const hooks = [
      { token: 'hook-token', dsh_approval_url: s.questionUrl.replace('/hook/dsh/question', '/hook/dsh/approval') },
      { token: 'hook-token', dsh_url: s.questionUrl.replace('/hook/dsh/question', '/hook/dsh') },
    ];
    for (let i = 0; i < hooks.length; i++) {
      let nextCalls = 0;
      const pending = plugin.answerQuestion(pluginRequest([{ id: 'q1', question: 'Pick?', options: [{ label: 'A' }] }]), async () => { nextCalls++; return 'next-called'; }, {
        pluginConfig: { questions: true, excludeCwd: [], excludeSessionIds: [] },
        hookConfig: hooks[i], timeoutMs: 5000,
      });
      const item = await waitFor(async () => {
        const j: any = await (await fetch(s.ui + 'api/inbox')).json();
        return j.items.find((x: any) => x.id.startsWith('dsh:question:') && x.pendingAction);
      }, 'derived question endpoint item ' + i);
      const answers = [answer('q1', ['A'])];
      const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, answers }) });
      assert.equal(res.status, 200);
      assert.deepEqual(await pending, { answers });
      assert.equal(nextCalls, 0);
    }
  } finally { await s.daemon.close(); }
});

test('concurrent abort after submitting an answer must not record succeeded (finish-confirmed afterDelivered)', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const ac = new AbortController();
    let nextCalled = 0;
    const req = pluginRequest([{ id: 'q1', question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }], ac.signal);
    const pending = plugin.answerQuestion(req, async () => { nextCalled++; return 'next-called'; }, {
      pluginConfig: { questions: true, excludeCwd: [], excludeSessionIds: [] },
      hookConfig: { token: 'hook-token', dsh_question_url: s.questionUrl }, timeoutMs: 20000,
    });
    const item = await waitFor(async () => {
      const j: any = await (await fetch(s.ui + 'api/inbox')).json();
      return j.items.find((x: any) => x.id.startsWith('dsh:question:') && x.pendingAction);
    }, 'pending question before concurrent abort');
    const resP = fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, answers: [answer('q1', ['A'])] }) });
    ac.abort();
    await resP;
    assert.equal(await pending, 'next-called');
    assert.equal(nextCalled, 1);
    await delay(60);
    const rs = resolutionsFor(s.ledgerPath, item.id);
    assert.equal(rs.some(r => r.status === 'succeeded'), false, 'aborted response must not mark answer succeeded');
  } finally { await s.daemon.close(); }
});


test('DSH answer resolution records content-free choice and two questions derive prepare:choice_differed', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const chosen: Array<{ id: string; selected: string[]; custom?: string }> = [];
    for (const [i, requestId] of ['choice-1', 'choice-2'].entries()) {
      const questions = [{ id: 'q1', question: 'Which mode?', options: [{ label: 'Fast' }, { label: 'Safe' }] }];
      const pending = plugin.answerQuestion(pluginRequest(questions), async () => 'next-called', {
        pluginConfig: { questions: true, excludeCwd: [], excludeSessionIds: [] },
        hookConfig: { token: 'hook-token', dsh_question_url: s.questionUrl }, timeoutMs: 20000,
      });
      const item = await waitFor(async () => {
        const j: any = await (await fetch(s.ui + 'api/inbox')).json();
        return j.items.find((x: any) => x.id.startsWith('dsh:question:') && x.pendingAction);
      }, 'pending question ' + i);
      // First answer is a custom answer (must never enter ledger); second takes the non-first option.
      const answers = i === 0 ? [answer('q1', [], 'SECRET_CUSTOM_ANSWER')] : [answer('q1', ['Safe'])];
      chosen.push(answers[0]);
      const res = await fetch(s.ui + 'api/resolution', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token },
        body: JSON.stringify({ requestId: item.id, answers }),
      });
      assert.equal(res.status, 200);
      await pending;
      await waitFor(async () => resolutionsFor(s.ledgerPath, item.id).some(r => r.status === 'succeeded') || undefined, 'succeeded resolution ' + i);
      const rs = resolutionsFor(s.ledgerPath, item.id);
      assert.deepEqual(rs.map(r => r.status), ['submitted', 'succeeded']);
      for (const r of rs) {
        assert.ok(r.choice);
        assert.deepEqual(Object.keys(r.choice!).sort(), ['choiceDiffered', 'customCount', 'questionCount']);
        assert.equal(r.choice!.questionCount, 1);
        assert.equal(r.choice!.customCount, i === 0 ? 1 : 0);
        assert.equal(r.choice!.choiceDiffered, true);
      }
      assert.equal(runVoid(() => requestId), undefined);
    }
    const ledgerText = readFileSync(s.ledgerPath, 'utf8');
    assert.equal(ledgerText.includes('SECRET_CUSTOM_ANSWER'), false, 'custom answer text must not enter ledger');
    const memories = deriveMemories(new Ledger(s.ledgerPath).all(), new Date());
    const choice = memories.find(m => m.topic === 'prepare' && m.claim.topic === 'prepare' && m.claim.signal === 'choice_differed');
    assert.ok(choice, 'two real DSH question resolutions derive prepare:choice_differed');
    assert.equal(choice.status, 'active');
    assert.equal(choice.support.length, 2);
    assert.deepEqual(choice.scope, { source: 'dsh', class: 'decide', kind: 'decision' });
  } finally { await s.daemon.close(); }
});
function runVoid(_fn: () => string): undefined { return undefined; }


test('notManaged question is not claimed before ingestion and writes no ledger record', async () => {
  const s = await setup(true, FRAME, {
    config: { ...config, judgeLlm: true },
    judgeFn: async () => ({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'private question', boundary: 'notManaged', boundaryItem: '家人 / 朋友私聊' }),
  });
  try {
    const res = await fetch(s.questionUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(questionPayload('notmanaged-question')) });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.handled, false, 'notManaged falls back to the source instead of claiming the question');
    assert.equal(new Ledger(s.ledgerPath).all().length, 0, 'no ledger record is written');
  } finally { await s.daemon.close(); }
});

test('DSH question: a slow Judge still returns to the native flow before the source deadline', async () => {
  const slowJudge = { class: 'decide', priority: 2, kind: 'decision', intent: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'slow judge', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'ok' } };
  const s = await setup(true, undefined, { config: { ...config, judgeLlm: true }, judgeFn: async () => { await delay(1500); return slowJudge; } });
  try {
    const started = Date.now();
    const res = await fetch(s.questionUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(questionPayload('slow-question-1', questionsFixture(), { timeout_ms: 800 })) });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.handled, false, 'the slow judge must not hold the HTTP response past the lease');
    assert.ok(elapsed < 1400, 'response returns before the source can time out (got ' + elapsed + 'ms; judge runs 1500ms)');
    const all = new Ledger(s.ledgerPath).all() as any[];
    const reqEv = all.find(e => e.kind === 'request_received' && e.request.source === 'dsh');
    const rs = all.filter(e => e.kind === 'resolution' && (!reqEv || e.resolution.requestId === reqEv.request.id)).map(e => e.resolution);
    assert.ok(rs.some(r => r.status === 'returned_to_source'), 'early fallback is recorded honestly as returned_to_source');
    assert.equal(rs.some(r => r.status === 'submitted' || r.status === 'succeeded' || r.status === 'timeout'), false, 'no answer, receipt, or timeout is fabricated');
    await delay(1100);
    const allAfter = new Ledger(s.ledgerPath).all();
    assert.equal(allAfter.some(e => e.kind === 'request_received'), false, 'an abandoned ingest must not claim the returned source question');
    assert.equal(allAfter.some(e => e.kind === 'allocation'), false);
  } finally { await s.daemon.close(); }
});
