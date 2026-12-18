import { useReadyTestModel } from './test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startAttentionDaemon } from './daemon.js';
import { Ledger } from './ledger.js';
import type { LedgerEvent } from './core/types.js';
import { describeCapabilities } from './core/autonomy.js';
import { loadFrame } from './frame.js';

const FRAME = [
  '# frame', '', '```yaml', 'domain: work', 'version: 1', 'status: active', 'todo: []',
  'never: [\"never-match\"]', 'goal:', '  - { id: g1, text: \"claude permission\", doneWhen: \"ok\" }',
  'outOfScope: []', 'windows:', '  - { id: w1, start: \"00:00\", end: \"23:59\", depth: deep, days: [all] }',
  'priorityRules: []', 'budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }', '```', '',
].join('\n');
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-permission-'));
  const framePath = join(dir, 'frame.md'); const ledgerPath = join(dir, 'ledger.jsonl'); const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, FRAME); writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n');
  const daemon = await startAttentionDaemon({ token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath, heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'), config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false }, uiPort: 0 });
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
  const s = await setup();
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

/** Clamp only very long timers so the real 550s hook deadline can be exercised quickly. */
async function withClampedLongTimers<T>(clampMs: number, fn: () => Promise<T>): Promise<T> {
  const realSetTimeout = globalThis.setTimeout;
  (globalThis as any).setTimeout = (handler: any, delay?: number, ...args: any[]) => realSetTimeout(handler, typeof delay === 'number' && delay >= 400_000 ? clampMs : delay, ...args);
  try { return await fn(); } finally { globalThis.setTimeout = realSetTimeout; }
}

function claudeResolutions(ledgerPath: string) {
  return (new Ledger(ledgerPath).all() as LedgerEvent[]).filter((e): e is Extract<LedgerEvent,{kind:'resolution'}> => e.kind === 'resolution').map(e => e.resolution);
}

test('Claude PermissionRequest: hook deadline times out fail-closed without granting', async () => {
  const s = await setup();
  try {
    const started = Date.now();
    const res = await withClampedLongTimers(120, () => fetch(s.daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(payload()) }));
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.deepEqual(body, { ok: true }, 'timeout returns no allow/deny decision so Claude falls back to its native prompt');
    assert.ok(elapsed < 5000, 'timeout path must use the server timer, not hang: ' + elapsed + 'ms');
    const rs = claudeResolutions(s.ledgerPath);
    assert.equal(rs.length, 1);
    assert.equal(rs[0].capability, 'claude.permission');
    assert.equal(rs[0].status, 'timeout');
    assert.equal(rs[0].verb, undefined);
    assert.equal(rs[0].by, undefined);
    assert.equal(rs[0].error, 'claude permission wait timed out');
    assert.equal(rs.some(r => r.status === 'succeeded' || r.status === 'submitted'), false, 'timeout must never look like a grant');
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

test('Claude PermissionRequest: ingest rejection fails fast, cancels the lease, and records a clear failure', async () => {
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
    assert.ok(elapsed < 2500, 'ingest failure must fail fast instead of waiting for the 550s hook timeout: ' + elapsed + 'ms');
    const rs = claudeResolutions(s.ledgerPath);
    assert.equal(rs.length, 1, 'exactly one failed resolution, not a late timeout');
    assert.equal(rs[0].capability, 'claude.permission');
    assert.equal(rs[0].status, 'failed');
    assert.equal(rs[0].verb, undefined);
    assert.equal(rs[0].by, undefined);
    assert.match(rs[0].error ?? '', /ingest failed/i);
    assert.equal(rs.some(r => r.status === 'succeeded' || r.status === 'timeout' || r.status === 'submitted'), false);
    const inbox: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal((inbox.items || []).some((x: any) => x.pendingAction), false);
  } finally { await s.daemon.close(); }
});
