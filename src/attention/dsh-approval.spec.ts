import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startAttentionDaemon } from './daemon.js';
import { loadFrame } from './frame.js';
import { Ledger } from './ledger.js';
import { normalizeDshApproval } from './integrations/dsh.js';
import { terminalStates } from './core/terminal-state.js';
import { traceRequest } from './core/trace.js';
import type { LedgerEvent } from './core/types.js';

// Isolate from the developer's hozo.config.json: the streaming prepare fakes below
// depend on the runtime default; a local attention.runtime=false must not change this suite.
const isolatedConfigDir = mkdtempSync(join(tmpdir(), 'hozo-dsh-approval-config-'));
const isolatedConfigPath = join(isolatedConfigDir, 'hozo.config.json');
writeFileSync(isolatedConfigPath, JSON.stringify({ attention: { runtime: true }, model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
delete process.env.HOZO_ATTENTION_RUNTIME; // isolate from an externally disabled runtime as well
process.env.HOZO_CONFIG = isolatedConfigPath;

const FRAME = [
  '# frame', '', '```yaml',
  'domain: work', 'version: 1', 'status: active', 'todo: []',
  'never: ["never-match"]',
  'goal:', '  - { id: g1, text: "dsh approval", doneWhen: "ok" }',
  'outOfScope: []',
  'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep, days: [all] }',
  'priorityRules: []',
  'budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }',
  '```', '',
].join('\n');

const config = { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false };
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

function streamResult(text: string) {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: 'stream-start', warnings: [] });
        controller.enqueue({ type: 'text-start', id: '1' });
        controller.enqueue({ type: 'text-delta', id: '1', delta: text });
        controller.enqueue({ type: 'text-end', id: '1' });
        controller.enqueue({ type: 'finish', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } });
        controller.close();
      },
    }),
    rawCall: { rawPrompt: null, rawSettings: {} },
    rawResponse: { headers: {} },
  };
}

async function setup(dshEnabled = true, frameText = FRAME, extra: any = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dsh-approval-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, frameText);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  dsh:\n    enabled: ' + (dshEnabled ? 'true' : 'false') + '\n');
  const daemon = await startAttentionDaemon({
    token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config, uiPort: 0,
    ...extra,
  });
  assert.ok(daemon.ui, 'ui server should start on uiPort=0');
  const html = await (await fetch(daemon.ui!.url)).text();
  const m = /<meta name="hozo-token" content="([^"]+)"/.exec(html);
  assert.ok(m, 'ui token should be embedded');
  return { dir, daemon, ledgerPath, token: m![1], ui: daemon.ui!.url, approvalUrl: daemon.handle.url.replace('/hook/claude', '/hook/dsh/approval') };
}

function approvalPayload(id: string, tool = 'bash', reason = 'need permission to run') {
  return { kind: 'approval_request', request_id: id, session_id: 's1', cwd: 'F:/proj', tool_name: tool, call_id: 'call-' + id, reason };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, what: string): Promise<T> {
  for (let i = 0; i < 150; i++) {
    const v = await fn();
    if (v) return v;
    await delay(20);
  }
  throw new Error('timeout waiting for ' + what);
}

/** Test-side DSH source acknowledgement (same POST the real plugin sends after consuming outcome). */
async function ackDsh(s: { approvalUrl: string }, body: any): Promise<void> {
  const r = await fetch(new URL(body.ackUrl, s.approvalUrl), {
    method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' },
    body: JSON.stringify({ resolutionId: body.resolutionId, outcome: body.outcome }),
  });
  assert.equal(r.status, 200);
}

test('normalizeDshApproval keeps stable sourceRef and is decide/priority 2', () => {
  const r = normalizeDshApproval(approvalPayload('abc') as any);
  assert.equal(r?.id, 'dsh:approval:abc');
  assert.equal(r?.class, 'decide');
  assert.equal(r?.priority, 2);
  assert.equal(r?.sourceRef?.approvalRequestId, 'abc');
  assert.equal(r?.sourceRef?.toolName, 'bash');
  assert.equal(r?.noMerge, true);
  assert.ok(r?.deadline && Date.parse(r.deadline) > Date.now());
  assert.equal(normalizeDshApproval({ kind: 'approval_request' }), null);
});

test('DSH approval roundtrip: allow_once becomes allowed-once with resolution receipt', async () => {
  const s = await setup();
  try {
    const approval = fetch(s.approvalUrl, {
      method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' },
      body: JSON.stringify(approvalPayload('allow-1')),
    });
    const id = 'dsh:approval:allow-1';
    const item = await waitFor(async () => {
      const j: any = await (await fetch(s.ui + 'api/inbox')).json();
      return j.items.find((x: any) => x.id === id);
    }, 'approval inbox item');
    assert.deepEqual(item.pendingAction.options.map((o: any) => o.verb), ['allow_once', 'reject']);
    const res = await fetch(s.ui + 'api/resolution', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': s.token },
      body: JSON.stringify({ requestId: id, verb: 'allow_once' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json() as any).outcome, 'allowed-once');
    const approvalRes = await approval;
    assert.equal(approvalRes.status, 200);
    const body: any = await approvalRes.json();
    assert.equal(body.handled, true);
    assert.equal(body.outcome, 'allowed-once');
    await ackDsh(s, body);
    const events = new Ledger(s.ledgerPath).all() as LedgerEvent[];
    const resolutions = events.filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution');
    assert.deepEqual(resolutions.map(e => e.resolution.status), ['submitted', 'succeeded']);
    assert.equal(resolutions.at(-1)?.resolution.receipt?.outcome, 'allowed-once');
    assert.equal(resolutions.at(-1)?.resolution.capability, 'dsh.approval');
    assert.match(traceRequest(events, id).map(x => x.text).join('\n'), /resolution succeeded .*outcome=allowed-once/);
    await delay(30);
    const after: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal(after.items.some((x: any) => x.id === id), false, 'resolved item should leave pending');
    const again = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(again.status, 404);
  } finally { await s.daemon.close(); }
});

test('DSH source ack is required: outcome response alone stays submitted until ack', async () => {
  const s = await setup();
  try {
    const approval = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('ack-required-1')) });
    const id = 'dsh:approval:ack-required-1';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id); }, 'approval item');
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) });
    assert.equal(res.status, 200);
    const body: any = await (await approval).json();
    assert.equal(body.outcome, 'allowed-once');
    await delay(30);
    const pre = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id).map(e => e.resolution.status);
    assert.deepEqual(pre, ['submitted'], 'must not mark succeeded until source ack');
    const ackUrl = new URL(body.ackUrl, s.approvalUrl);
    for (const invalid of [{ resolutionId: body.resolutionId }, { resolutionId: body.resolutionId, outcome: 123 }, { resolutionId: body.resolutionId, outcome: 'rejected' }]) {
      const bad = await fetch(ackUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(invalid) });
      assert.equal(bad.status, 409);
    }
    const stillSubmitted = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id).map(e => e.resolution.status);
    assert.deepEqual(stillSubmitted, ['submitted'], 'invalid or mismatched ack must not settle success');
    await ackDsh(s, body);
    const post = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id).map(e => e.resolution.status);
    assert.deepEqual(post, ['submitted', 'succeeded']);
  } finally { await s.daemon.close(); }
});

test('DSH approval roundtrip: reject becomes rejected; invalid verb leaves pending', async () => {
  const s = await setup();
  try {
    const approval = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('reject-1')) });
    const id = 'dsh:approval:reject-1';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id); }, 'approval item');
    const bad = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'maybe' }) });
    assert.equal(bad.status, 400);
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(res.status, 200);
    assert.equal((await res.json() as any).outcome, 'rejected');
    const body: any = await (await approval).json();
    assert.equal(body.outcome, 'rejected');
    await ackDsh(s, body);
    const ev = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution');
    assert.equal(ev.at(-1)?.resolution.status, 'succeeded');
    assert.equal(ev.at(-1)?.resolution.verb, 'reject');
    assert.equal(ev.at(-1)?.resolution.receipt?.outcome, 'rejected');
  } finally { await s.daemon.close(); }
});

test('disabled dsh source: approval payload is not claimed and is not ingested', async () => {
  const s = await setup(false);
  try {
    const r = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('off-1')) });
    const body: any = await r.json();
    assert.equal(body.handled, false);
    assert.equal(new Ledger(s.ledgerPath).all().length, 0);
  } finally { await s.daemon.close(); }
});

test('abort cancels the pending approval and leaves a cancelled resolution', async () => {
  const s = await setup();
  try {
    const ctrl = new AbortController();
    const approval = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('abort-1')), signal: ctrl.signal }).catch(() => null);
    const id = 'dsh:approval:abort-1';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id); }, 'approval item');
    ctrl.abort();
    const final = await waitFor(async () => {
      const ev = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution');
      return ev.find(e => e.resolution.requestId === id && e.resolution.status === 'cancelled');
    }, 'cancelled resolution');
    assert.equal(final.resolution.verb, undefined);
    assert.equal(final.resolution.by, undefined);
    assert.equal(final.resolution.receipt?.outcome, 'cancelled');
    const st = terminalStates(new Ledger(s.ledgerPath).all());
    assert.notEqual(st.get(id), 'resolved', 'cancelled must not be closed');
    const afterCancel: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.ok(afterCancel.items.some((x: any) => x.id === id), 'cancelled item stays in pending inbox');
    await approval;
  } finally { await s.daemon.close(); }
});
test('DSH plugin approval answerer: opt-in + Hozo pending decision roundtrip', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'c1', reason: 'need to run' };
    const options = { approvals: true, excludeCwd: [], excludeSessionIds: [] };
    const hook = { token: 'hook-token', dsh_approval_url: s.approvalUrl };
    const pending = plugin.answerApproval(req, async () => 'next-called', { pluginConfig: options, hookConfig: hook, timeoutMs: 20000 });
    const item = await waitFor(async () => {
      const j: any = await (await fetch(s.ui + 'api/inbox')).json();
      return j.items.find((x: any) => x.id.startsWith('dsh:approval:'));
    }, 'plugin-generated approval item');
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, verb: 'allow_once' }) });
    assert.equal(res.status, 200);
    assert.equal(await pending, 'allowed-once');
    const ignored = await plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { ...options, approvals: false }, hookConfig: hook });
    assert.equal(ignored, 'next-called');
    const excluded = await plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { ...options, excludeSessionIds: ['s1'] }, hookConfig: hook });
    assert.equal(excluded, 'next-called');
  } finally { await s.daemon.close(); }
});

test('DSH host approval/decided triggers ack; before host decision it stays submitted', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'host-ack-call-1', reason: 'host ack test' };
    plugin.noteApprovalSessionEvent({ type: 'approval/asked', data: { id: 'appr-host-1', toolName: 'bash', callId: 'host-ack-call-1' } });
    const pending = plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: s.approvalUrl }, timeoutMs: 20000 });
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id.startsWith('dsh:approval:')); }, 'host ack approval item');
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, verb: 'allow_once' }) });
    assert.equal(res.status, 200);
    assert.equal(await pending, 'allowed-once');
    await delay(30);
    let statuses = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === item.id).map(e => e.resolution.status);
    assert.deepEqual(statuses, ['submitted'], 'answerApproval returned before DSH host decision; must not be succeeded yet');
    plugin.noteApprovalSessionEvent({ type: 'approval/decided', data: { id: 'appr-host-1', outcome: 'allowed-once' } });
    await waitFor(async () => {
      statuses = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === item.id).map(e => e.resolution.status);
      return statuses.includes('succeeded') ? true : undefined;
    }, 'succeeded after host approval/decided');
    assert.deepEqual(statuses, ['submitted', 'succeeded']);
  } finally { await s.daemon.close(); }
});

test('DSH no-callId approval correlates via session/toolName and acks only after host decided', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', reason: 'no callid' };
    plugin.noteApprovalSessionEvent({ type: 'approval/asked', data: { id: 'appr-nocall-1', toolName: 'bash' } }, { id: 's1' });
    const pending = plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: s.approvalUrl }, timeoutMs: 20000 });
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id.startsWith('dsh:approval:')); }, 'no-callid approval item');
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, verb: 'allow_once' }) });
    assert.equal(res.status, 200);
    assert.equal(await pending, 'allowed-once');
    await delay(30);
    let statuses = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === item.id).map(e => e.resolution.status);
    assert.deepEqual(statuses, ['submitted'], 'no-callId must not ack early either');
    plugin.noteApprovalSessionEvent({ type: 'approval/decided', data: { id: 'appr-nocall-1', outcome: 'allowed-once' } });
    await waitFor(async () => {
      statuses = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === item.id).map(e => e.resolution.status);
      return statuses.includes('succeeded') ? true : undefined;
    }, 'succeeded after host decided without callId');
    assert.deepEqual(statuses, ['submitted', 'succeeded']);
  } finally { await s.daemon.close(); }
});

test('overlapping no-callId approvals fail closed: no asked reuse, both stay submitted', async () => {
  // @ts-expect-error plain JS plugin
  const plugin: any = await import('../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const session = { id: 's-overlap', header: { cwd: 'F:/proj' } };
    const reqA = { agent: { id: 'a1', session }, toolName: 'bash', reason: 'overlap-A' };
    const reqB = { agent: { id: 'a1', session }, toolName: 'bash', reason: 'overlap-B' };
    plugin.noteApprovalSessionEvent({ type: 'approval/asked', data: { id: 'appr-overlap-A', toolName: 'bash' } }, session);
    plugin.noteApprovalSessionEvent({ type: 'approval/asked', data: { id: 'appr-overlap-B', toolName: 'bash' } }, session);
    const opts = { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: s.approvalUrl }, timeoutMs: 20000 };
    const pa = plugin.answerApproval(reqA, async () => 'next-called', opts);
    const pb = plugin.answerApproval(reqB, async () => 'next-called', opts);
    const items = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); const its = j.items.filter((x: any) => x.id.startsWith('dsh:approval:')); return its.length === 2 ? its : undefined; }, 'two overlapping approvals');
    const r1 = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: items[0].id, verb: 'allow_once' }) });
    const r2 = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: items[1].id, verb: 'reject' }) });
    assert.equal(r1.status, 200); assert.equal(r2.status, 200);
    assert.deepEqual([await pa, await pb].sort(), ['allowed-once', 'rejected']);
    await delay(30);
    const statuses = () => new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution').map(e => e.resolution.status);
    assert.deepEqual(statuses(), ['submitted', 'submitted']);
    plugin.noteApprovalSessionEvent({ type: 'approval/decided', data: { id: 'appr-overlap-A', outcome: 'allowed-once' } });
    plugin.noteApprovalSessionEvent({ type: 'approval/decided', data: { id: 'appr-overlap-B', outcome: 'rejected' } });
    await delay(100);
    assert.deepEqual(statuses(), ['submitted', 'submitted'], 'ambiguous no-callId matches must not ack or reuse an asked');
  } finally { await s.daemon.close(); }
});

test('two approval requests with the same summary are not merged', async () => {
  const s = await setup();
  try {
    const a = approvalPayload('same-a'); const b = approvalPayload('same-b');
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(a) });
    const fb = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(b) });
    const ia = 'dsh:approval:same-a', ib = 'dsh:approval:same-b';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); const ids = j.items.map((x: any) => x.id); return ids.includes(ia) && ids.includes(ib); }, 'both same-summary approval items');
    const events = new Ledger(s.ledgerPath).all();
    assert.equal(events.filter(e => e.kind === 'merge').length, 0);
    const r1 = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: ia, verb: 'allow_once' }) });
    const r2 = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: ib, verb: 'reject' }) });
    assert.equal(r1.status, 200); assert.equal(r2.status, 200);
    assert.equal((await (await fa).json() as any).outcome, 'allowed-once');
    assert.equal((await (await fb).json() as any).outcome, 'rejected');
  } finally { await s.daemon.close(); }
});

test('pending approval is urgent even under quiet hours and zero interruption cap', async () => {
  const quiet = FRAME.replace('priorityRules: []', 'priorityRules: []\nquiet:\n  - { start: "00:00", end: "23:59", days: [all] }')
    .replace('interruptionsPerHour: 50', 'interruptionsPerHour: 0');
  const s = await setup(true, quiet);
  try {
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('quiet-1')) });
    const id = 'dsh:approval:quiet-1';
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.surface.groups.find((g: any) => g.id === 'focus').items.find((x: any) => x.id === id); }, 'quiet-approval in focus');
    assert.equal(item.deliveryState.kind, 'urgent');
    assert.deepEqual(item.pendingAction.options.map((o: any) => o.verb), ['allow_once', 'reject']);
    const r = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) });
    assert.equal(r.status, 200);
    assert.equal((await (await fa).json() as any).outcome, 'allowed-once');
  } finally { await s.daemon.close(); }
});

test('concurrent double resolution only succeeds once', async () => {
  const s = await setup();
  try {
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('double-1')) });
    const id = 'dsh:approval:double-1';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id); }, 'approval item');
    const h = { 'content-type': 'application/json', 'x-hozo-token': s.token };
    const [r1, r2] = await Promise.all([
      fetch(s.ui + 'api/resolution', { method: 'POST', headers: h, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) }),
      fetch(s.ui + 'api/resolution', { method: 'POST', headers: h, body: JSON.stringify({ requestId: id, verb: 'reject' }) }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 404]);
    assert.equal((await (await fa).json() as any).outcome, 'allowed-once');
  } finally { await s.daemon.close(); }
});

test('plugin timeout aborts pending wait and returns unavailable; cancellation stays pending', async () => {
  // @ts-expect-error plain JS plugin has no declaration file
  const plugin: any = await import('../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'c1', reason: 'need to run' };
    const out = await plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: s.approvalUrl }, timeoutMs: 80 });
    assert.equal(out, 'unavailable');
    const ev = await waitFor(async () => {
      const all = new Ledger(s.ledgerPath).all();
      const reqEv = all.find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.source === 'dsh');
      if (!reqEv) return undefined;
      return all.find((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === reqEv.request.id && e.resolution.status === 'timeout');
    }, 'timeout resolution');
    assert.equal(ev.resolution.receipt?.outcome, 'unavailable');
    assert.equal(ev.resolution.by, undefined);
  } finally { await s.daemon.close(); }
});

test('plugin registers approval/request with prepend; offline Hozo falls back to next', async () => {
  // @ts-expect-error plain JS plugin has no declaration file
  const plugin: any = await import('../../integrations/dsh-plugin/index.js');
  const calls: any[] = [];
  plugin.apply({ on: (name: string, fn: any, options: any) => calls.push({ name, fn, options }) });
  const h = calls.find(x => x.name === 'approval/request');
  assert.ok(h);
  assert.deepEqual(h.options, { prepend: true });
  const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'c1', reason: 'need to run' };
  const out = await plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: 'http://127.0.0.1:1/nope' }, timeoutMs: 2000 });
  assert.equal(out, 'next-called');
});

test('plugin passes through when Hozo handles:false (source disabled) or HTTP is non-200', async () => {
  // @ts-expect-error plain JS plugin has no declaration file
  const plugin: any = await import('../../integrations/dsh-plugin/index.js');
  const off = await setup(false);
  try {
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'c1', reason: 'need to run' };
    const cfg = { approvals: true, excludeCwd: [], excludeSessionIds: [] };
    const out = await plugin.answerApproval(req, async () => 'next-called', { pluginConfig: cfg, hookConfig: { token: 'hook-token', dsh_approval_url: off.approvalUrl }, timeoutMs: 5000 });
    assert.equal(out, 'next-called');
    assert.equal(new Ledger(off.ledgerPath).all().length, 0);
  } finally { await off.daemon.close(); }
  const on = await setup(true);
  try {
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'c1', reason: 'need to run' };
    const out = await plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'wrong-token', dsh_approval_url: on.approvalUrl }, timeoutMs: 5000 });
    assert.equal(out, 'next-called');
    assert.equal(new Ledger(on.ledgerPath).all().length, 0);
  } finally { await on.daemon.close(); }
});

test('daemon close cancels a pending approval and does not hang', async () => {
  const s = await setup();
  let closed = false;
  try {
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('close-1')) }).catch(() => null);
    const id = 'dsh:approval:close-1';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id); }, 'approval item');
    let tid: any;
    const timeout = new Promise<never>((_, reject) => { tid = setTimeout(() => reject(new Error('daemon close hung')), 10000); });
    try { await Promise.race([s.daemon.close(), timeout]); } finally { clearTimeout(tid); }
    closed = true;
    const ev = new Ledger(s.ledgerPath).all().find((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id);
    assert.ok(ev);
    assert.equal(ev.resolution.status, 'cancelled');
    await fa;
  } finally { if (!closed) await s.daemon.close(); }
});
test('long-reason approval under autonomy level2 is not turned into an analysis escape/autoHandled', async () => {
  const frame2 = FRAME.replace('priorityRules: []', 'priorityRules: []\nautonomy: { level: 2 }');
  const s = await setup(true, frame2);
  try {
    const reason = 'x'.repeat(240);
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('long-1', 'bash', reason)) });
    const id = 'dsh:approval:long-1';
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.surface.groups.find((g: any) => g.id === 'focus').items.find((x: any) => x.id === id); }, 'long-reason approval in focus');
    assert.ok(item.pendingAction);
    const ev = new Ledger(s.ledgerPath).all();
    assert.equal(ev.filter(e => e.kind === 'escapes').length, 0);
    const alloc = [...ev].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(id))!.allocation;
    assert.equal(alloc.disposition, 'accept');
    const r = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) });
    assert.equal(r.status, 200);
    assert.equal((await (await fa).json() as any).outcome, 'allowed-once');
  } finally { await s.daemon.close(); }
});

test('never-matched approval keeps pending buttons: promoted to focus, not falsely autoHandled', async () => {
  const f = FRAME.replace('never: ["never-match"]', 'never: ["bash"]');
  const s = await setup(true, f);
  try {
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('never-1')) });
    const id = 'dsh:approval:never-1';
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); const g = j.surface.groups.find((x: any) => x.id === 'focus'); return g && g.items.find((x: any) => x.id === id); }, 'never approval item in focus');
    assert.equal(item.allocation.disposition, 'reject');
    assert.deepEqual(item.pendingAction.options.map((o: any) => o.verb), ['allow_once', 'reject']);
    const j: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal(j.surface.groups.find((x: any) => x.id === 'handled').items.some((x: any) => x.id === id), false);
    const status = await fetch(s.ui + 'api/status');
    assert.equal(status.status, 200, 'promoted pending orphan must not break /api/status');
    const r = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(r.status, 200);
    assert.equal((await (await fa).json() as any).outcome, 'rejected');
  } finally { await s.daemon.close(); }
});
test('request.signal abort near the deadline is cancelled, not timeout', async () => {
  // @ts-expect-error plain JS plugin has no declaration file
  const plugin: any = await import('../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const ac = new AbortController();
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'near-deadline', reason: 'abort close to deadline', signal: ac.signal };
    const started = Date.now();
    const pending = plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: s.approvalUrl }, timeoutMs: 3000 });
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.request?.sourceRef?.callId === 'near-deadline'); }, 'near-deadline approval item');
    const wait = 2000 - (Date.now() - started);
    if (wait > 0) await delay(wait);
    ac.abort();
    const out = await pending;
    const elapsed = Date.now() - started;
    assert.equal(out, 'cancelled');
    assert.ok(elapsed < 3000, 'abort must happen before deadline: ' + elapsed);
    const ev = await waitFor(async () => {
      const all = new Ledger(s.ledgerPath).all();
      const reqEv = all.find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.sourceRef?.callId === 'near-deadline');
      if (!reqEv) return undefined;
      return all.find((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.status === 'cancelled' && e.resolution.requestId === reqEv.request.id);
    }, 'cancelled resolution near deadline');
    assert.equal(ev.resolution.receipt?.outcome, 'cancelled');
    assert.equal(ev.resolution.by, undefined);
  } finally { await s.daemon.close(); }
});

function withAutonomyGrant(verb: 'allow_once' | 'reject', tool = 'bash') {
  return FRAME.replace('priorityRules: []', [
    'priorityRules: []',
    'autonomy:',
    '  level: 3',
    '  actionGrants:',
    '    - { capability: dsh.approval, verb: ' + verb + ', toolNames: [' + tool + '] }',
  ].join('\n'));
}

test('level3 exact actionGrant auto-resolves DSH allow_once as by:a_attn with authorization evidence', async () => {
  const s = await setup(true, withAutonomyGrant('allow_once', 'bash'));
  try {
    const res = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('auto-1')) });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.handled, true);
    assert.equal(body.outcome, 'allowed-once');
    await ackDsh(s, body);
    const id = 'dsh:approval:auto-1';
    const r = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id).map(e => e.resolution);
    assert.equal(r.length, 2);
    assert.equal(r[0].status, 'submitted');
    assert.equal(r[0].by, 'a_attn');
    assert.equal(r[1].status, 'succeeded');
    assert.equal(r[1].by, 'a_attn');
    assert.equal(r[1].verb, 'allow_once');
    assert.equal(r[1].authorization?.level, 3);
    assert.equal(r[1].authorization?.capability, 'bounded_act');
    assert.equal(r[1].authorization?.allowed, true);
    assert.equal(r[1].authorization?.grantCapability, 'dsh.approval');
    assert.equal(r[1].authorization?.grantVerb, 'allow_once');
    const st: any = await (await fetch(s.ui + 'api/autonomy')).json();
    assert.equal(st.capabilityStatus.find((x: any) => x.id === 'bounded_act')?.uses, 1);
  } finally { await s.daemon.close(); }
});

test('revoking autonomy/actionGrants stops A_attn acting: next approval requires the user', async () => {
  const s = await setup(true, withAutonomyGrant('allow_once', 'bash'));
  try {
    const first = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('auto-revoke-1')) });
    assert.equal((await first.json() as any).outcome, 'allowed-once');
    const rv = await fetch(s.ui + 'api/autonomy', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ level: 0 }) });
    assert.equal(rv.status, 200);
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('auto-revoke-2')) });
    const id = 'dsh:approval:auto-revoke-2';
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id); }, 'revoked approval pending for user');
    assert.ok(item.pendingAction);
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await pending).json() as any).outcome, 'rejected');
    const last = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id).at(-1)?.resolution;
    assert.equal(last?.by, 'user');
    assert.equal(last?.authorization, undefined);
  } finally { await s.daemon.close(); }
});

test('actionGrant verb is exact: reject grant auto-resolves rejected, not allowed-once', async () => {
  const s = await setup(true, withAutonomyGrant('reject', 'bash'));
  try {
    const res = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('auto-reject-1')) });
    const body: any = await res.json();
    assert.equal(body.outcome, 'rejected');
    const last = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === 'dsh:approval:auto-reject-1').at(-1)?.resolution;
    assert.equal(last?.by, 'a_attn');
    assert.equal(last?.authorization?.grantVerb, 'reject');
  } finally { await s.daemon.close(); }
});

test('a delayed judge upgrade to absorb blocks early bounded_act auto decision', async () => {
  const grantFrame = withAutonomyGrant('allow_once', 'bash').replace('outOfScope: []', 'outOfScope: []\npolicies: [P-ATTN-02]');
  const s = await setup(true, grantFrame, {
    config: { ...config, judgeLlm: true },
    judgeFn: async () => { await delay(80); return { class: 'outcome', priority: 1, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'late outcome' }; },
  });
  try {
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('late-judge-1')) });
    const id = 'dsh:approval:late-judge-1';
    const final = await waitFor(async () => {
      const all = new Ledger(s.ledgerPath).all();
      const a = all.find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.revision === 2);
      return a?.allocation;
    }, 'judge revision 2 allocation');
    assert.equal(final.disposition, 'absorb');
    const before = new Ledger(s.ledgerPath).all().filter(e => e.kind === 'resolution' && e.resolution.requestId === id);
    assert.equal(before.length, 0, 'must not auto-act before the judge reallocation settles');
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(rr.status, 200);
    const pendingBody: any = await (await pending).json();
    assert.equal(pendingBody.outcome, 'rejected');
    await ackDsh(s, pendingBody);
    const after = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id);
    assert.ok(after.length >= 2);
    assert.equal(after.at(-1)?.resolution.by, 'user');
    assert.equal(after.at(-1)?.resolution.authorization, undefined);
  } finally { await s.daemon.close(); }
});

test('a judge failure/settling error fails closed: no bounded_act auto and user decides', async () => {
  const grantFrame = withAutonomyGrant('allow_once', 'bash').replace('outOfScope: []', 'outOfScope: []\npolicies: [P-ATTN-02]');
  const s = await setup(true, grantFrame, {
    config: { ...config, judgeLlm: true },
    judgeFn: async () => { await delay(30); throw new Error('judge network failure'); },
  });
  try {
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('judge-fail-1')) });
    const id = 'dsh:approval:judge-fail-1';
    await waitFor(async () => new Ledger(s.ledgerPath).all().some(e => e.kind === 'request_received' && e.request.id === id), 'request received before judge failure');
    await delay(200);
    const before = new Ledger(s.ledgerPath).all().filter(e => e.kind === 'resolution' && e.resolution.requestId === id);
    assert.equal(before.length, 0, 'judge failure must not fall back to the pre-judge accept for auto');
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await pending).json() as any).outcome, 'rejected');
    const after = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id);
    assert.equal(after.at(-1)?.resolution.by, 'user');
    assert.equal(after.at(-1)?.resolution.authorization, undefined);
  } finally { await s.daemon.close(); }
});

test('revoking autonomy while judge is pending prevents a stale auto absorb', async () => {
  const frame2 = FRAME.replace('outOfScope: []', 'outOfScope: []\npolicies: [P-ATTN-02]').replace('priorityRules: []', 'priorityRules: []\nautonomy: { level: 2 }');
  let release!: (j: any) => void;
  let started!: () => void;
  const startedP = new Promise<void>(r => { started = r; });
  const judgeP = new Promise<any>(r => { release = r; });
  const s = await setup(true, frame2, { config: { ...config, judgeLlm: true }, judgeFn: async () => { started(); return await judgeP; } });
  try {
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('revoke-judge-1')) });
    const id = 'dsh:approval:revoke-judge-1';
    await startedP;
    const rv = await fetch(s.ui + 'api/autonomy', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ level: 0 }) });
    assert.equal(rv.status, 200);
    release({ class: 'outcome', priority: 1, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'late outcome after revoke' });
    const final = await waitFor(async () => { const a = new Ledger(s.ledgerPath).all().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.revision === 2); return a?.allocation; }, 'post-revoke judge allocation');
    assert.equal(final.disposition, 'accept');
    assert.equal(final.autonomy?.allowed, false);
    const before = new Ledger(s.ledgerPath).all().filter(e => e.kind === 'resolution' && e.resolution.requestId === id);
    assert.equal(before.length, 0);
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await pending).json() as any).outcome, 'rejected');
  } finally { await s.daemon.close(); }
});

test('judge+prepare LLM result is preserved by the final commit (comparison before cutRef mutation)', async () => {
  const level1 = FRAME.replace('priorityRules: []', 'priorityRules: []\nautonomy: { level: 1 }');
  let prepareCalls = 0;
  const prepareModel = {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {},
    doGenerate: async () => { throw new Error('direct generateText should not be used'); },
    doStream: async () => { prepareCalls++; return streamResult('【结论】LLM prepared'); },
  } as any;
  const s = await setup(true, level1, {
    config: { ...config, judgeLlm: true },
    judgeFn: async () => ({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'fake' }),
    prepareModel, prepareModelId: 'fake-prepare',
  });
  try {
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('llm-prep-1')) });
    const id = 'dsh:approval:llm-prep-1';
    await waitFor(async () => new Ledger(s.ledgerPath).all().some(e => e.kind === 'allocation' && e.allocation.revision === 2), 'judge revision 2');
    const prepared = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === id).at(-1)?.prepared;
    assert.equal(prepareCalls, 1);
    assert.equal(prepared?.engine, 'llm');
    assert.match(prepared?.content ?? '', /LLM prepared/);
    const df = await fetch(s.ui + 'api/defer', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ id, reason: 'defer promoted regression' }) });
    assert.equal(df.status, 200);
    const afterDefer: any = await (await fetch(s.ui + 'api/inbox')).json();
    const promoted = afterDefer.surface.groups.find((g: any) => g.id === 'focus').items.find((x: any) => x.id === id);
    assert.equal(promoted?.prepared?.engine, 'llm');
    assert.match(promoted?.prepared?.content ?? '', /LLM prepared/);
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await pending).json() as any).outcome, 'allowed-once');
  } finally { await s.daemon.close(); }
});

test('deferred pending approval stays one focus item with deliveryState and /api/status is 200', async () => {
  const s = await setup();
  try {
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('defer-pending-1')) });
    const id = 'dsh:approval:defer-pending-1';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.surface.groups.some((g: any) => g.items.some((x: any) => x.id === id)); }, 'pending approval before defer');
    const df = await fetch(s.ui + 'api/defer', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ id, reason: 'defer pending for status regression' }) });
    assert.equal(df.status, 200);
    const st = await fetch(s.ui + 'api/status');
    assert.equal(st.status, 200, 'deferred pending approval must not break /api/status');
    const j: any = await (await fetch(s.ui + 'api/inbox')).json();
    const focus = j.surface.groups.find((g: any) => g.id === 'focus');
    assert.equal(focus.items.filter((x: any) => x.id === id).length, 1);
    assert.equal(typeof focus.items.find((x: any) => x.id === id).deliveryState?.kind, 'string');
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await fa).json() as any).outcome, 'rejected');
  } finally { await s.daemon.close(); }
});

test('LLM prepared is not reused after Frame context changes during prepare await', async () => {
  const level1 = FRAME.replace('priorityRules: []', 'priorityRules: []\nautonomy: { level: 1 }');
  let release!: () => void;
  let started!: () => void;
  const startedP = new Promise<void>(r => { started = r; });
  const gate = new Promise<void>(r => { release = r; });
  const prepareModel = {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {},
    doGenerate: async () => { throw new Error('direct generateText should not be used'); },
    doStream: async () => { started(); await gate; return streamResult('【结论】LLM OLD GOAL'); },
  } as any;
  const s = await setup(true, level1, {
    config: { ...config, judgeLlm: true },
    judgeFn: async () => ({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'fake' }),
    prepareModel, prepareModelId: 'fake-prepare',
  });
  try {
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('llm-stale-1')) });
    const id = 'dsh:approval:llm-stale-1';
    await startedP;
    const fp = join(s.dir, 'frame.md');
    const version = loadFrame(fp).version;
    const upd = await fetch(s.ui + 'api/frame/update', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ confirm: true, version, goal: 'NEW GOAL', doneWhen: 'still done' }) });
    assert.equal(upd.status, 200);
    release();
    await waitFor(async () => new Ledger(s.ledgerPath).all().some(e => e.kind === 'allocation' && e.allocation.revision === 2), 'judge revision 2 after frame change');
    const prepared = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === id).at(-1)?.prepared;
    assert.equal(prepared?.engine, 'template');
    assert.doesNotMatch(prepared?.content ?? '', /LLM OLD GOAL/);
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await pending).json() as any).outcome, 'allowed-once');
  } finally { await s.daemon.close(); }
});
