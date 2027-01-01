import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startAttentionDaemon } from '../transport/daemon.js';
import { Ledger } from '../infrastructure/ledger.js';
import type { LedgerEvent } from '../core/types.js';
import { describeCapabilities } from '../core/autonomy.js';
import { loadFrame } from '../application/frame.js';

const FRAME = [
  '# frame', '', '```yaml', 'domain: work', 'version: 1', 'status: active', 'todo: []',
  'never: [\"never-match\"]', 'goal:', '  - { id: g1, text: \"claude permission\", doneWhen: \"ok\" }',
  'outOfScope: []', 'windows:', '  - { id: w1, start: \"00:00\", end: \"23:59\", depth: deep, days: [all] }',
  'priorityRules: []', 'budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }', '```', '',
].join('\n');
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

async function setup(extra: any = {}, frameText = FRAME) {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-permission-'));
  const framePath = join(dir, 'frame.md'); const ledgerPath = join(dir, 'ledger.jsonl'); const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, frameText); writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n');
  const daemon = await startAttentionDaemon({ token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath, heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'), config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false }, uiPort: 0, ...extra });
  assert.ok(daemon.ui); const html = await (await fetch(daemon.ui!.url)).text(); const m = /<meta name="hozo-token" content="([^"]+)"/.exec(html); assert.ok(m);
  return { daemon, ledgerPath, token: m![1], ui: daemon.ui!.url };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, what: string): Promise<T> { for (let i=0;i<150;i++) { const v=await fn(); if(v) return v; await delay(20); } throw new Error('timeout waiting for '+what); }

function payload() { return { hook_event_name: 'PermissionRequest', session_id: 's-claude-perm', tool_name: 'Bash', tool_input: { command: 'echo hi' } }; }

test('Claude PermissionRequest: waits for Hozo resolution and returns allow decision', async () => {
  const s = await setup();
  try {
    const pending = fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) });
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => String(x.id).startsWith('claude-hook:')); }, 'claude inbox item');
    assert.equal(item.pendingAction.capability, 'claude.permission');
    assert.deepEqual(item.pendingAction.options.map((o: any) => o.verb), ['allow_once', 'reject']);
    const st: any = await (await fetch(s.ui + 'api/status')).json();
    const focus = st.surface.groups.find((g: any) => g.id === 'focus');
    assert.ok(focus && focus.items.some((x: any) => x.id === item.id && x.pendingAction?.capability === 'claude.permission'), 'Claude pending must project into focus/status');
    const r = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, verb: 'allow_once' }) });
    assert.equal(r.status, 200);
    const hookRes = await pending; assert.equal(hookRes.status, 200);
    const body: any = await hookRes.json(); assert.equal(body.hookSpecificOutput.hookEventName, 'PermissionRequest'); assert.equal(body.hookSpecificOutput.decision.behavior, 'allow'); assert.deepEqual(body.hookSpecificOutput.decision.updatedInput, { command: 'echo hi' });
    const ev = new Ledger(s.ledgerPath).all() as LedgerEvent[]; const rs = ev.filter((e): e is Extract<LedgerEvent,{kind:'resolution'}> => e.kind === 'resolution');
    assert.equal(rs.length, 2); assert.equal(rs[0].resolution.capability, 'claude.permission'); assert.equal(rs[0].resolution.status, 'submitted'); assert.equal(rs[1].resolution.status, 'succeeded'); assert.equal(rs[1].resolution.receipt?.source, 'claude'); assert.equal(rs[1].resolution.receipt?.outcome, 'allowed-once');
    await delay(30); const after: any = await (await fetch(s.ui + 'api/inbox')).json(); assert.equal((after.items || []).some((x: any) => x.id === item.id), false, 'resolved Claude permission must leave pending after delivered');
  } finally { await s.daemon.close(); }
});

test('Claude PermissionRequest: reject resolves to deny decision and records succeeded only after response', async () => {
  const s = await setup();
  try {
    const pending = fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) });
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => String(x.id).startsWith('claude-hook:')); }, 'claude inbox item');
    assert.equal((await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, verb: 'reject' }) })).status, 200);
    const body: any = await (await pending).json(); assert.equal(body.hookSpecificOutput.decision.behavior, 'deny');
    const rs = (new Ledger(s.ledgerPath).all() as LedgerEvent[]).filter((e): e is Extract<LedgerEvent,{kind:'resolution'}> => e.kind === 'resolution');
    assert.equal(rs.length, 2); assert.equal(rs[0].resolution.status, 'submitted'); assert.equal(rs[1].resolution.status, 'succeeded');
  } finally { await s.daemon.close(); }
});

test('Claude PermissionRequest: identical payloads are independent requests (no hash collision/auto-allow), and submit resolves each', async () => {
  const s = await setup();
  try {
    const req = () => fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) });
    const pendingClaude = async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return (j.items || []).filter((x: any) => String(x.id).startsWith('claude-hook:') && x.pendingAction); };
    const p1 = req(); const p2 = req();
    const items = await waitFor(async () => { const its = await pendingClaude(); return its.length === 2 ? its : undefined; }, 'two independent Claude permissions');
    assert.equal(new Set(items.map((x: any) => x.id)).size, 2);
    const resolve = (id: string, verb: string) => fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb }) });
    assert.equal((await resolve(items[0].id, 'allow_once')).status, 200); assert.equal((await resolve(items[1].id, 'reject')).status, 200);
    const bs = [await (await p1).json(), await (await p2).json()].map((b: any) => b.hookSpecificOutput.decision.behavior).sort();
    assert.deepEqual(bs, ['allow', 'deny']);
    const res = () => (new Ledger(s.ledgerPath).all() as LedgerEvent[]).filter((e): e is Extract<LedgerEvent,{kind:'resolution'}> => e.kind === 'resolution');
    assert.equal(res().length, 4); assert.equal(new Set(res().map(e => e.resolution.requestId)).size, 2);
    // A later identical payload is a NEW request, never an auto-allow from the previous decision.
    const p3 = req(); const found3 = await waitFor(async () => { const old = new Set(items.map((x: any) => x.id)); const its = await pendingClaude(); return its.find((x: any) => !old.has(x.id)); }, 'new pending for repeated payload');
    let settled = false; void p3.then(() => { settled = true; }); await delay(100); assert.equal(settled, false);
    assert.equal((await resolve(found3.id, 'reject')).status, 200); const b3: any = await (await p3).json(); assert.equal(b3.hookSpecificOutput.decision.behavior, 'deny');
    assert.equal(res().length, 6);
  } finally { await s.daemon.close(); }
});


test('Claude PermissionRequest: level3 exact actionGrant auto-resolves allow_once and records a_attn authorization', async () => {
  const s = await setup({ config: M10_CONFIG, judgeFn: async () => m10SufficientJudge });
  try {
    const framePath = join(s.ledgerPath, '..', 'frame.md');
    writeFileSync(framePath, FRAME.replace('priorityRules: []', 'priorityRules: []\nautonomy: { level: 3, actionGrants: [ { capability: claude.permission, verb: allow_once, toolNames: [Bash] } ] }'));
    const res = await fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) });
    assert.equal(res.status, 200); const body: any = await res.json(); assert.equal(body.hookSpecificOutput.decision.behavior, 'allow');
    const rs = (new Ledger(s.ledgerPath).all() as LedgerEvent[]).filter((e): e is Extract<LedgerEvent,{kind:'resolution'}> => e.kind === 'resolution');
    assert.equal(rs.length, 2); assert.equal(rs[0].resolution.status, 'submitted'); assert.equal(rs[1].resolution.status, 'succeeded'); assert.equal(rs[1].resolution.by, 'a_attn'); assert.equal(rs[1].resolution.authorization?.grantCapability, 'claude.permission'); assert.equal(rs[1].resolution.authorization?.grantVerb, 'allow_once');
    const used = describeCapabilities(loadFrame(framePath), new Ledger(s.ledgerPath).all()).find(x => x.id === 'bounded_act'); assert.equal(used?.uses, 1); assert.equal(used?.granted, true);
  } finally { await s.daemon.close(); }
});

test('P3 quick-grant from a pending Claude PermissionRequest enables an exact 24h claude.permission allow_once with a_attn authorization', async () => {
  const s = await setup({ config: M10_CONFIG, judgeFn: async () => m10SufficientJudge });
  try {
    const hookHeaders = { authorization: 'Bearer hook-token', 'content-type': 'application/json' };
    const uiHeaders = { 'content-type': 'application/json', 'x-hozo-token': s.token };
    const pending1 = fetch(s.daemon.handle.url, { method: 'POST', headers: hookHeaders, body: JSON.stringify(payload()) });
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return (j.items || []).find((x: any) => String(x.id).startsWith('claude-hook:') && x.pendingAction); }, 'claude pending permission');
    assert.equal(item.pendingAction.capability, 'claude.permission');
    assert.equal(item.request.sourceRef.toolName, 'Bash');
    const grantRes = await fetch(s.ui + 'api/autonomy/quick-grant', { method: 'POST', headers: uiHeaders, body: JSON.stringify({ capability: 'claude.permission', toolName: 'Bash', requestId: item.id }) });
    assert.equal(grantRes.status, 200);
    const gj: any = await grantRes.json();
    assert.equal(gj.actionGrant.capability, 'claude.permission');
    assert.equal(gj.actionGrant.verb, 'allow_once');
    assert.deepEqual(gj.actionGrant.toolNames, ['Bash']);
    assert.ok(Date.parse(gj.actionGrant.expiresAt) > Date.now() + 23.5 * 3600_000);
    const wrongCap = await fetch(s.ui + 'api/autonomy/quick-grant', { method: 'POST', headers: uiHeaders, body: JSON.stringify({ capability: 'dsh.approval', toolName: 'Bash', requestId: item.id }) });
    assert.equal(wrongCap.status, 409);
    const resolve = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: uiHeaders, body: JSON.stringify({ requestId: item.id, verb: 'allow_once' }) });
    assert.equal(resolve.status, 200);
    const firstBody: any = await (await pending1).json();
    assert.equal(firstBody.hookSpecificOutput.decision.behavior, 'allow');
    const res2 = await fetch(s.daemon.handle.url, { method: 'POST', headers: hookHeaders, body: JSON.stringify(payload()) });
    assert.equal(res2.status, 200);
    const body2: any = await res2.json();
    assert.equal(body2.hookSpecificOutput.decision.behavior, 'allow');
    const auto = claudeResolutions(s.ledgerPath).filter(r => r.by === 'a_attn');
    assert.equal(auto.length, 2);
    assert.equal(auto[0].status, 'submitted');
    assert.equal(auto[1].status, 'succeeded');
    assert.equal(auto[1].authorization?.capability, 'bounded_act');
    assert.equal(auto[1].authorization?.grantCapability, 'claude.permission');
    assert.equal(auto[1].authorization?.grantVerb, 'allow_once');
    assert.equal(auto[1].receipt?.outcome, 'allowed-once');
    const other = { ...payload(), tool_name: 'Write', tool_input: { file_path: 'x' } };
    const pending3 = fetch(s.daemon.handle.url, { method: 'POST', headers: hookHeaders, body: JSON.stringify(other) });
    const item3 = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return (j.items || []).find((x: any) => String(x.id).startsWith('claude-hook:') && x.pendingAction); }, 'uncovered Write permission pending');
    assert.equal(item3.request.sourceRef.toolName, 'Write');
    const rr3 = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: uiHeaders, body: JSON.stringify({ requestId: item3.id, verb: 'reject' }) });
    assert.equal(rr3.status, 200);
    const body3: any = await (await pending3).json();
    assert.equal(body3.hookSpecificOutput.decision.behavior, 'deny');
  } finally { await s.daemon.close(); }
});

/** Clamp only very long timers so the real 550s hook deadline can be exercised quickly. */
async function withClampedLongTimers<T>(clampMs: number, fn: () => Promise<T>): Promise<T> {
  const realSetTimeout = globalThis.setTimeout;
  (globalThis as any).setTimeout = (handler: any, delay?: number, ...args: any[]) => realSetTimeout(handler, typeof delay === 'number' && delay >= 400_000 ? clampMs : delay, ...args);
  try { return await fn(); } finally { globalThis.setTimeout = realSetTimeout; }
}

function claudeResolutions(ledgerPath: string) {
  return (new Ledger(ledgerPath).all() as LedgerEvent[]).filter((e): e is Extract<LedgerEvent,{kind:'resolution'}> => e.kind === 'resolution').map(e => e.resolution);
}

test('Claude PermissionRequest: early native fallback returns to source before the deadline without granting', async () => {
  const s = await setup();
  try {
    const started = Date.now();
    const res = await withClampedLongTimers(120, () => fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) }));
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.deepEqual(body, { ok: true }, 'early fallback returns no allow/deny decision so Claude falls back to its native prompt');
    assert.ok(elapsed < 5000, 'fallback path must use the server timer, not hang: ' + elapsed + 'ms');
    const rs = claudeResolutions(s.ledgerPath);
    assert.equal(rs.length, 1);
    assert.equal(rs[0].capability, 'claude.permission');
    assert.equal(rs[0].status, 'returned_to_source');
    assert.equal(rs[0].verb, undefined);
    assert.equal(rs[0].by, undefined);
    assert.equal(rs[0].error, 'Hozo returned the source decision before its deadline');
    assert.equal(rs.some(r => r.status === 'timeout'), false, 'an early release is recorded as returned_to_source, not as a timeout');
    assert.equal(rs.some(r => r.status === 'succeeded' || r.status === 'submitted'), false, 'fallback must never look like a grant');
    await delay(40);
    const inbox: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal((inbox.items || []).some((x: any) => x.pendingAction), false, 'timeout must clear the pending action');
  } finally { await s.daemon.close(); }
});

test('Claude PermissionRequest: client abort cancels the pending lease and never records success', async () => {
  const s = await setup();
  try {
    const ac = new AbortController();
    const pending = fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()), signal: ac.signal }).catch(() => null);
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return (j.items || []).find((x: any) => String(x.id).startsWith('claude-hook:') && x.pendingAction); }, 'claude inbox item before abort');
    assert.equal(item.pendingAction.capability, 'claude.permission');
    ac.abort();
    await pending;
    const rs = await waitFor(async () => { const all = claudeResolutions(s.ledgerPath); return all.some(r => r.requestId === item.id && r.status === 'cancelled') ? all : undefined; }, 'cancelled Claude resolution');
    assert.deepEqual(rs.filter(r => r.requestId === item.id).map(r => r.status), ['cancelled']);
    assert.equal(rs.find(r => r.requestId === item.id)?.verb, undefined);
    assert.equal(rs.find(r => r.requestId === item.id)?.by, undefined);
    await delay(60);
    assert.equal(claudeResolutions(s.ledgerPath).some(r => r.status === 'succeeded'), false, 'an aborted hook response must not mark success');
    const inbox: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal((inbox.items || []).some((x: any) => x.pendingAction), false, 'abort must clear the pending action');
  } finally { await s.daemon.close(); }
});

test('Claude PermissionRequest: unreadable Frame makes Hozo not ready and leaves the decision to Claude without records', async () => {
  const s = await setup();
  try {
    const framePath = join(s.ledgerPath, '..', 'frame.md');
    writeFileSync(framePath, '# frame\n```yaml\n[unterminated\n');
    const started = Date.now();
    // If the rejection is swallowed again, the clamped deadline fires at 5s and these assertions fail.
    const res = await withClampedLongTimers(5000, () => fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) }));
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.hookSpecificOutput, undefined, 'ingest failure must not grant a permission decision');
    assert.ok(elapsed < 2500, 'unready Hozo must fail fast instead of waiting for the 550s hook timeout: ' + elapsed + 'ms');
    const rs = claudeResolutions(s.ledgerPath);
    assert.equal(rs.length, 0, 'Hozo does not claim an unready permission request');
    const inbox: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal((inbox.items || []).some((x: any) => x.pendingAction), false);
  } finally { await s.daemon.close(); }
});


test('notManaged Claude PermissionRequest falls back without ingesting or cancelling into a failure record', async () => {
  const s = await setup({
    config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true },
    judgeFn: async () => ({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'private permission', boundary: 'notManaged', boundaryItem: '家人 / 朋友私聊' }),
  });
  try {
    const res = await fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(!!body.hookSpecificOutput, false, 'no permission decision is returned; Claude falls back to its own prompt');
    assert.equal(new Ledger(s.ledgerPath).all().length, 0, 'no request, allocation, judge, prepared or failure resolution is written');
  } finally { await s.daemon.close(); }
});

test('readiness race during the permission judge await: Claude falls back without a hook decision or failure record', async () => {
  const prevConfig = process.env.HOZO_CONFIG;
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-permission-race-'));
  const mockCfg = join(dir, 'mock.config.json');
  writeFileSync(mockCfg, JSON.stringify({ model: { provider: 'mock', name: 'mock-model' } }));
  let flipped = false;
  const s = await setup({
    config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true },
    judgeFn: async () => { process.env.HOZO_CONFIG = mockCfg; flipped = true; return { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, form: 'now', rationale: 'race judge' }; },
  });
  try {
    const res = await fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(flipped, true, 'the judge await observed the readiness flip');
    assert.equal(!!body.hookSpecificOutput, false, 'Claude receives no Hozo permission decision');
    assert.equal(new Ledger(s.ledgerPath).all().length, 0, 'no request or failure resolution is written for the unclaimed permission');
  } finally {
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    await s.daemon.close();
  }
});

test('blocking permission defers Prepare LLM until the source is claimed, then upgrades', async () => {
  let prepareCalls = 0;
  const streamResult = (text: string) => ({ stream: new ReadableStream({ start(controller) { controller.enqueue({ type: 'stream-start', warnings: [] }); controller.enqueue({ type: 'text-start', id: '1' }); controller.enqueue({ type: 'text-delta', id: '1', delta: text }); controller.enqueue({ type: 'text-end', id: '1' }); controller.enqueue({ type: 'finish', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } }); controller.close(); } }), rawCall: { rawPrompt: null, rawSettings: {} }, rawResponse: { headers: {} } });
  const prepareModel = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {}, doGenerate: async () => { throw new Error('direct generateText should not be used'); }, doStream: async () => { prepareCalls++; return streamResult('LLM permission draft'); } } as any;
  const s = await setup({
    config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: true, judgeLlm: true },
    judgeFn: async () => ({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, form: 'now', rationale: 'judge' }),
    prepareModel, prepareModelId: 'fake-prepare',
  });
  try {
    const pending = fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) });
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => String(x.id).startsWith('claude-hook:')); }, 'claude inbox item');
    assert.equal(prepareCalls, 0, 'Prepare LLM must not run before the blocking permission is claimed');
    const r = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, verb: 'allow_once' }) });
    assert.equal(r.status, 200);
    const hookRes = await pending; assert.equal(hookRes.status, 200); const body: any = await hookRes.json(); assert.equal(body.hookSpecificOutput.decision.behavior, 'allow');
    await waitFor(async () => prepareCalls === 1, 'post-claim Prepare LLM');
  } finally { await s.daemon.close(); }
});

const GENERAL_M10_FRAME = FRAME.replace('priorityRules: []', 'priorityRules: []\npreset: general\npolicies: [P-ATTN-02]');
const GRANTED_M10_WORK_FRAME = FRAME.replace('priorityRules: []', 'priorityRules: []\ncapabilityGrants:\n  - { id: m10.source_return, grantedBy: owner, grantedAt: "2027-01-01T00:00:00Z", evidenceRefs: [owner-ok] }');
const m10SourceJudge = { class: 'decide' as const, priority: 2, kind: 'decision' as const, v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now' as const, rationale: 'needs source analysis', origin: 'llm' as const, intent: 'decision' as const, m10: { sufficiency: 'source_analysis_required' as const, grounds: { analyzed: ['known path'], impacts: ['known impact'], missing: ['run the failing test and explain root cause'] }, rationale: 'only the source can supply this analysis' }, urgency: { immediate: false, evidence: [] } };
const M10_CONFIG = { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true };
const m10SufficientJudge = { class: 'decide' as const, priority: 2, kind: 'decision' as const, v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now' as const, rationale: 'grounds sufficient', origin: 'llm' as const, intent: 'decision' as const, m10: { sufficiency: 'sufficient' as const, grounds: { analyzed: ['path'], impacts: ['impact'], missing: [] }, rationale: 'enough grounds' }, urgency: { immediate: false, evidence: [] } };

test('Claude PermissionRequest: general Frame M10 source-analysis return denies with methodology/grounds and a delivered receipt', async () => {
  const s = await setup({ config: M10_CONFIG, judgeFn: async () => m10SourceJudge }, GENERAL_M10_FRAME);
  try {
    const hookRes = await fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) });
    assert.equal(hookRes.status, 200);
    const body: any = await hookRes.json();
    assert.equal(body.hookSpecificOutput.hookEventName, 'PermissionRequest');
    assert.equal(body.hookSpecificOutput.decision.behavior, 'deny', 'M10 return must never allow the action');
    const message = String(body.hookSpecificOutput.decision.message ?? '');
    assert.match(message, /M10 decision-sufficiency check/);
    assert.match(message, /run the failing test and explain root cause/);
    assert.match(message, /Do not execute the requested action/);
    assert.equal(/allowed-once|allow_once/.test(message), false);
    const rs = await waitFor(async () => { const list = (new Ledger(s.ledgerPath).all() as LedgerEvent[]).filter((e): e is Extract<LedgerEvent,{kind:'resolution'}> => e.kind === 'resolution'); const ok = list.find(e => e.resolution.status === 'succeeded'); return ok ? list : undefined; }, 'M10 delivered resolution');
    const submitted = rs[0].resolution; const settled = rs[rs.length - 1].resolution;
    assert.equal(submitted.status, 'submitted');
    assert.equal(submitted.capability, 'claude.permission');
    assert.equal(submitted.authorization?.capability, 'm10.source_return');
    assert.equal(submitted.m10Feedback?.channel, 'claude.permission_deny_message');
    assert.equal(submitted.m10Feedback?.state, 'pending');
    assert.equal(settled.status, 'succeeded');
    assert.equal(settled.receipt?.source, 'claude');
    assert.equal(settled.receipt?.outcome, 'rejected');
    assert.equal(settled.m10Feedback?.state, 'delivered');
    assert.ok(settled.m10Feedback?.at);
    assert.ok(settled.m10Feedback?.textSha256);
    const events = new Ledger(s.ledgerPath).all() as any[];
    assert.equal(events.some(e => e.kind === 'resolution' && e.resolution?.authorization?.grantCapability === 'bounded_act'), false);
    const status: any = await (await fetch(s.ui + 'api/status')).json();
    const all = status.surface.groups.flatMap((g: any) => g.items);
    const item = all.find((i: any) => i.id.startsWith('claude-hook:') && i.id.includes('PermissionRequest'));
    assert.ok(item, 'source return appears in the normal surface/closed history');
    assert.equal(item.hozoHandle, '打回（M10 依据不足）');
    assert.notEqual(item.hozoHandle, '有界代行');
  } finally { await s.daemon.close(); }
});

test('Claude PermissionRequest: Frame without m10.source_return grant never auto-sends M10 feedback', async () => {
  const s = await setup({ config: M10_CONFIG, judgeFn: async () => m10SourceJudge });
  try {
    const pending = fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) });
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return (j.items || []).find((x: any) => String(x.id).startsWith('claude-hook:') && x.pendingAction); }, 'pending non-general Claude approval');
    const r = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, verb: 'reject' }) });
    assert.equal(r.status, 200);
    const body: any = await (await pending).json();
    assert.equal(body.hookSpecificOutput.decision.behavior, 'deny');
    assert.equal(body.hookSpecificOutput.decision.message, 'Denied by Hozo');
    const rs = (new Ledger(s.ledgerPath).all() as LedgerEvent[]).filter((e): e is Extract<LedgerEvent,{kind:'resolution'}> => e.kind === 'resolution');
    assert.equal(rs.some(e => e.resolution.authorization?.capability === 'm10.source_return'), false);
    assert.equal(rs.some(e => e.resolution.m10Feedback), false, 'an ungranted Frame keeps its own authority boundary');
    assert.equal(rs.some(e => e.resolution.by === 'user' && e.resolution.status === 'succeeded'), true);
  } finally { await s.daemon.close(); }
});

test('Claude PermissionRequest: hand-authored Frame with explicit m10.source_return grant auto-returns with feedback and receipt', async () => {
  const s = await setup({ config: M10_CONFIG, judgeFn: async () => m10SourceJudge }, GRANTED_M10_WORK_FRAME);
  try {
    const hookRes = await fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) });
    assert.equal(hookRes.status, 200);
    const body: any = await hookRes.json();
    assert.equal(body.hookSpecificOutput.decision.behavior, 'deny', 'M10 return must never allow the action');
    const message = String(body.hookSpecificOutput.decision.message ?? '');
    assert.match(message, /M10 decision-sufficiency check/);
    assert.match(message, /run the failing test and explain root cause/);
    assert.match(message, /Do not execute the requested action/);
    assert.equal(/allowed-once|allow_once/.test(message), false);
    const rs = await waitFor(async () => { const list = (new Ledger(s.ledgerPath).all() as LedgerEvent[]).filter((e): e is Extract<LedgerEvent,{kind:'resolution'}> => e.kind === 'resolution'); const ok = list.find(e => e.resolution.status === 'succeeded'); return ok ? list : undefined; }, 'explicit-grant M10 delivered resolution');
    const submitted = rs[0].resolution; const settled = rs[rs.length - 1].resolution;
    assert.equal(submitted.status, 'submitted');
    assert.equal(submitted.authorization?.capability, 'm10.source_return');
    assert.equal(submitted.m10Feedback?.state, 'pending');
    assert.equal(settled.status, 'succeeded');
    assert.equal(settled.receipt?.source, 'claude');
    assert.equal(settled.receipt?.outcome, 'rejected');
    assert.equal(settled.m10Feedback?.state, 'delivered');
    const status: any = await (await fetch(s.ui + 'api/status')).json();
    assert.deepEqual(status.frame.capabilityGrants, [{ id: 'm10.source_return', grantedBy: 'owner', grantedAt: '2027-01-01T00:00:00Z', evidenceRefs: ['owner-ok'] }]);
    const sr = status.frame.capabilityAvailability.availability.find((x: any) => x.id === 'm10.source_return');
    assert.equal(sr.granted, true);
    assert.equal(sr.source, 'frame');
    assert.equal(sr.reason, 'granted');
  } finally { await s.daemon.close(); }
});

test('Claude PermissionRequest: client abort during a slow Judge abandons the ingest and writes no stale claim', async () => {
  const slowJudge = { class: 'decide', priority: 2, kind: 'decision', intent: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'slow judge', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'ok' } };
  const s = await setup({ config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true }, judgeFn: async () => { await delay(1500); return slowJudge; } });
  try {
    const ac = new AbortController();
    const pending = fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()), signal: ac.signal }).catch(() => null);
    await delay(200);
    ac.abort();
    await pending;
    await waitFor(async () => claudeResolutions(s.ledgerPath).some(r => r.status === 'cancelled') || undefined, 'cancelled resolution');
    await delay(1700);
    const all = new Ledger(s.ledgerPath).all() as any[];
    assert.equal(all.some(e => e.kind === 'request_received' && e.request.source === 'claude'), false, 'a cancelled hook must not later claim the request');
    assert.equal(all.some(e => e.kind === 'allocation'), false);
    assert.equal(all.some(e => e.kind === 'prepared'), false);
    assert.equal(all.some(e => e.kind === 'judge'), false);
    assert.equal(claudeResolutions(s.ledgerPath).some(r => r.status === 'succeeded' || r.status === 'submitted'), false);
    const inbox: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal((inbox.items || []).some((x: any) => x.source === 'claude'), false, 'no stale Claude blocker appears in the inbox');
  } finally { await s.daemon.close(); }
});
