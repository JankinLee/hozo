import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { startUiServer } from '../transport/ui.js';
import { ingestRequest } from '../application/ingest.js';
import { loadFrame } from '../application/frame.js';
import { startAttentionDaemon } from '../transport/daemon.js';
import { terminalStates } from '../core/terminal-state.js';
import { hasUsableBoundedActGrant } from '../core/bounded-act.js';
import {
  AGENTOS_DECISION_CAPABILITY,
  AGENTOS_DECISION_HANDOFF,
  AGENTOS_DECISION_UNSUPPORTED_REASON,
  agentosInterruptedRequests,
  agentosSourceRef,
  latestAgentOsResolution,
} from './agentos-decision.js';
import { agentosChannelStatus, pendingUnavailableViewMap, pendingViewMap, statusPayload } from '../transport/ui-read-model.js';
import { DshApprovalBroker } from './approval-bridge.js';
import type { AttentionRequest, LedgerEvent, ResolutionRecord } from '../core/types.js';
import { readJsonArray } from './sources/generic.js';

// N2: AgentOS (harness-os) has no public decision writeback interface (no A2A / HTTP decision API).
// The old E1 agentos.decision channel must stay dead: read-only handoff, never buttons / HTTP.
const FRAME = [
  '# frame', '', '```yaml', 'domain: work', 'version: 1', 'status: active', 'todo: []',
  'never: ["never-match"]', 'goal:', '  - { id: g1, text: "agentos decisions", doneWhen: "ok" }',
  'outOfScope: []', 'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep, days: [all] }',
  'priorityRules: []', 'budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }', '```', '',
].join('\n');
const AUTONOMOUS_FRAME = FRAME.replace('priorityRules: []', 'priorityRules: []\nautonomy: { level: 3, actionGrants: [ { capability: agentos.decision, verb: resume } ] }');

const UI_TOKEN = 'ui-token';
const UI_HEADERS = { 'content-type': 'application/json', 'x-hozo-token': UI_TOKEN };
const OLD_ENV_KEYS = ['HOZO_AGENTOS_ATTENTION_PORT', 'HOZO_AGENTOS_ATTENTION_TOKEN', 'HOZO_AGENTOS_ATTENTION_TIMEOUT_MS'] as const;

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, what: string, timeoutMs = 5000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('timeout waiting for ' + what);
    await delay(15);
  }
}

interface SeedEntry { dispatchId: string; status: string; source?: string; summary?: string; }
async function seedLedger(dir: string, entries: SeedEntry[]) {
  const framePath = join(dir, 'frame.md');
  writeFileSync(framePath, FRAME);
  const ledgerPath = join(dir, 'ledger.jsonl');
  const ledger = new Ledger(ledgerPath);
  const frame = loadFrame(framePath);
  for (const entry of entries) {
    const source = entry.source ?? 'agentos';
    const request: AttentionRequest = {
      id: source + ':' + entry.dispatchId + ':' + entry.status,
      source,
      summary: entry.summary ?? ('Resume interrupted dispatch ' + entry.dispatchId),
      class: 'decide',
      priority: 2,
      kind: 'decision',
      provenance: 'agent_output',
      evidenceRefs: ['inbox#' + entry.dispatchId],
      sourceRef: { dispatchId: entry.dispatchId, status: entry.status },
    };
    const result = await ingestRequest(request, frame, ledger);
    assert.equal(result.kind, 'ingested', 'seed ingest for ' + request.id);
  }
  return { framePath, ledgerPath, ledger };
}

function resolutionsFor(ledgerPath: string, requestId?: string): ResolutionRecord[] {
  return new Ledger(ledgerPath).all()
    .filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && (requestId === undefined || e.resolution.requestId === requestId))
    .map(e => e.resolution);
}

function requestEvent(id: string, dispatchId: string, status: string | undefined, source = 'agentos'): Extract<LedgerEvent, { kind: 'request_received' }> {
  return {
    kind: 'request_received', at: '2026-12-15T00:00:00.000Z',
    request: { id, source, summary: 's ' + id, class: 'decide', priority: 2, sourceRef: { dispatchId, ...(status === undefined ? {} : { status }) } },
  };
}
function resolutionEvent(requestId: string, status: ResolutionRecord['status'], attempt = 1): Extract<LedgerEvent, { kind: 'resolution' }> {
  return {
    kind: 'resolution', at: '2026-12-15T00:00:01.000Z',
    resolution: { id: 'res_' + requestId + '_' + status, requestId, verb: 'resume', by: 'user', capability: AGENTOS_DECISION_CAPABILITY, status, attempt, idempotencyKey: requestId + ':resume:' + attempt, at: '2026-12-15T00:00:01.000Z' },
  };
}

function startStub(): Promise<{ port: number; calls: number; close: () => Promise<void> }> {
  return new Promise(resolve => {
    let calls = 0;
    const server = createServer((req, res) => { calls++; res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}'); });
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        port,
        get calls() { return calls; },
        close: () => new Promise<void>((ok, fail) => { server.close(error => error ? fail(error) : ok()); server.closeAllConnections?.(); }),
      } as any);
    });
  });
}

test('gating: only the latest interrupted AgentOS dispatch is a read-only handoff candidate', () => {
  const events: LedgerEvent[] = [
    requestEvent('agentos:d1:interrupted', 'd1', 'interrupted'),
    requestEvent('agentos:d2:pending', 'd2', 'pending'),
    requestEvent('agentos:d3:resuming', 'd3', 'resuming'),
    requestEvent('agentos:d4', 'd4', undefined),
    requestEvent('other:d5:interrupted', 'd5', 'interrupted', 'other'),
    requestEvent('agentos:d6:interrupted', 'd6', 'interrupted'), resolutionEvent('agentos:d6:interrupted', 'failed'),
    requestEvent('agentos:d7:interrupted', 'd7', 'interrupted'), resolutionEvent('agentos:d7:interrupted', 'succeeded'),
    requestEvent('agentos:d8:interrupted', 'd8', 'interrupted'), resolutionEvent('agentos:d8:interrupted', 'timeout'),
    requestEvent('agentos:d9:Interrupted', 'd9', 'Interrupted'),
    requestEvent('agentos:d1:interrupted', 'd1', 'interrupted'), requestEvent('agentos:d1:pending', 'd1', 'pending'),
  ];
  const candidates = agentosInterruptedRequests(events);
  assert.deepEqual(candidates.map(c => c.id).sort(), ['agentos:d6:interrupted', 'agentos:d8:interrupted', 'agentos:d9:Interrupted']);
  assert.deepEqual(candidates.find(c => c.id === 'agentos:d8:interrupted'), { id: 'agentos:d8:interrupted', dispatchId: 'd8' });
  assert.equal(candidates.some(c => c.id === 'agentos:d1:interrupted'), false, 'newer status for the same dispatch supersedes the old interrupted row');
  assert.equal(candidates.some(c => c.id === 'agentos:d2:pending'), false);
  assert.equal(candidates.some(c => c.id === 'agentos:d3:resuming'), false);
  assert.equal(candidates.some(c => c.id === 'agentos:d4'), false);
  assert.equal(candidates.some(c => c.id === 'other:d5:interrupted'), false);
  assert.equal(candidates.some(c => c.id === 'agentos:d7:interrupted'), false, 'a legacy succeeded writeback is no longer pending');
  assert.equal(JSON.stringify(candidates).includes('allow_once'), false);
  assert.equal(JSON.stringify(candidates).includes('options'), false, 'no button/option shape is derived any more');
  assert.equal(JSON.stringify(candidates).includes('reject'), false);
  assert.equal(latestAgentOsResolution(events, 'agentos:d8:interrupted')?.status, 'timeout');
  assert.equal(agentosSourceRef({ id: 'x', source: 'agentos', summary: 's', class: 'decide', priority: 2 }), null);
  assert.equal(agentosSourceRef({ id: 'x', source: 'agentos', summary: 's', class: 'decide', priority: 2, sourceRef: { dispatchId: 'd', status: 'interrupted' } })?.dispatchId, 'd');
  assert.equal(agentosSourceRef({ id: 'x', source: 'other', summary: 's', class: 'decide', priority: 2, sourceRef: { dispatchId: 'd', status: 'interrupted' } }), null);
});

test('AgentOS decision channel is always unavailable; old env config cannot make it live', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-channel-'));
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  agentos:\n    enabled: true\n    consentAt: null\n    mode: read_only\n    paths: []\n');
  const previous = new Map<string, string | undefined>();
  for (const key of OLD_ENV_KEYS) previous.set(key, process.env[key]);
  try {
    process.env.HOZO_AGENTOS_ATTENTION_PORT = '3210';
    process.env.HOZO_AGENTOS_ATTENTION_TOKEN = 'stale-agentos-token';
    process.env.HOZO_AGENTOS_ATTENTION_TIMEOUT_MS = '250';
    const st = agentosChannelStatus(sourcesPath);
    assert.equal(st.enabled, true);
    assert.equal(st.available, false, 'env configuration must never re-enable the dead E1 writeback channel');
    assert.equal(st.reason, AGENTOS_DECISION_UNSUPPORTED_REASON);
    assert.equal(st.handoff, AGENTOS_DECISION_HANDOFF);
    assert.match(st.reason, /没有公开的决策回写接口/);
    assert.match(st.reason, /A2A/);
    assert.match(st.handoff, /飞书/);
    assert.equal('requiredEnv' in st, false, 'no env var is advertised any more');
    const disabled = agentosChannelStatus(join(dir, 'missing-sources.yaml'));
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.available, false);
    assert.equal(disabled.reason, AGENTOS_DECISION_UNSUPPORTED_REASON);
  } finally {
    for (const key of OLD_ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('interrupted AgentOS dispatch stays visible read-only: handoff note, no pendingAction, no fake buttons', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-readonly-'));
  const seeded = await seedLedger(dir, [
    { dispatchId: 'd-int', status: 'interrupted' },
    { dispatchId: 'd-pend', status: 'pending' },
    { dispatchId: 'd-res', status: 'resuming' },
    { dispatchId: 'd-other', status: 'interrupted', source: 'other' },
  ]);
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  agentos:\n    enabled: true\n');
  const ui = await startUiServer({ port: 0, ledgerPath: seeded.ledgerPath, framePath: seeded.framePath, sourcesPath, workspace: join(dir, 'ws'), token: UI_TOKEN });
  try {
    const inbox: any = await (await fetch(ui.url + 'api/inbox')).json();
    const item = inbox.items.find((x: any) => x.id === 'agentos:d-int:interrupted');
    assert.ok(item, 'interrupted agentos item is in the inbox');
    assert.equal(item.pendingAction, undefined, 'no resume/terminate capability is projected');
    assert.deepEqual(item.pendingUnavailable, {
      capability: 'agentos.decision',
      reason: AGENTOS_DECISION_UNSUPPORTED_REASON,
      handoff: AGENTOS_DECISION_HANDOFF,
      dispatchId: 'd-int',
    });
    assert.equal(inbox.channels.agentos.available, false);
    assert.equal(inbox.channels.agentos.enabled, true);
    assert.equal(inbox.channels.agentos.reason, AGENTOS_DECISION_UNSUPPORTED_REASON);
    assert.equal(inbox.channels.agentos.handoff, AGENTOS_DECISION_HANDOFF);
    for (const id of ['agentos:d-pend:pending', 'agentos:d-res:resuming', 'other:d-other:interrupted']) {
      const other = inbox.items.find((x: any) => x.id === id);
      assert.ok(other, 'seeded item visible: ' + id);
      assert.equal(other.pendingAction, undefined, 'no pending capability for ' + id);
      assert.equal(other.pendingUnavailable, undefined, 'only interrupted agentos rows get the handoff note: ' + id);
    }

    const st: any = await (await fetch(ui.url + 'api/status')).json();
    assert.equal(st.channels.agentos.available, false);
    assert.equal(st.channels.agentos.reason, AGENTOS_DECISION_UNSUPPORTED_REASON);
    const focus = st.surface.groups.find((g: any) => g.id === 'focus');
    const focusItem = focus.items.find((x: any) => x.id === item.id);
    assert.ok(focusItem, 'interrupted dispatch stays visible in focus');
    assert.equal(focusItem.pendingAction, undefined);
    assert.equal(focusItem.pendingUnavailable?.capability, 'agentos.decision');
    assert.equal(focusItem.pendingUnavailable?.dispatchId, 'd-int');
    assert.match(focusItem.pendingUnavailable.reason, /没有公开的决策回写接口/);
    assert.match(focusItem.pendingUnavailable.handoff, /飞书/);
    assert.equal(st.surface.groups.some((g: any) => g.items.some((x: any) => x.pendingAction?.capability === 'agentos.decision')), false, 'no surface item gets an agentos pending action');

    const html = await (await fetch(ui.url)).text();
    assert.match(html, /AgentOS 决策通道不可用/);
    assert.match(html, /没有公开的决策回写接口/);
    assert.match(html, /飞书/);
    assert.match(html, /dispatchId: /);
    assert.equal(html.includes('HOZO_AGENTOS_ATTENTION_PORT'), false, 'UI must not tell the user to configure a dead env channel');
  } finally { await ui.close(); }
});

for (const verb of ['resume', 'terminate', 'allow_once', 'reject']) {
  test('AgentOS decision writeback fails closed for verb ' + verb + ': 503 unsupported, no HTTP attempt, no ledger resolution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-failclosed-'));
    const id = 'agentos:d-int:interrupted';
    const seeded = await seedLedger(dir, [{ dispatchId: 'd-int', status: 'interrupted' }]);
    const stub = await startStub();
    const previous = new Map<string, string | undefined>();
    for (const key of OLD_ENV_KEYS) previous.set(key, process.env[key]);
    try {
      // Even with the old dead-channel env pointing at a live loopback stub, no request may be sent.
      process.env.HOZO_AGENTOS_ATTENTION_PORT = String(stub.port);
      process.env.HOZO_AGENTOS_ATTENTION_TOKEN = 'stale-agentos-token';
      process.env.HOZO_AGENTOS_ATTENTION_TIMEOUT_MS = '250';
      const ui = await startUiServer({ port: 0, ledgerPath: seeded.ledgerPath, framePath: seeded.framePath, workspace: join(dir, 'ws'), token: UI_TOKEN });
      try {
        const res = await fetch(ui.url + 'api/resolution', { method: 'POST', headers: UI_HEADERS, body: JSON.stringify({ requestId: id, verb }) });
        const bodyText = await res.text();
        assert.equal(res.status, 503, bodyText);
        assert.equal(bodyText.includes('stale-agentos-token'), false, 'token must not be echoed');
        const body = JSON.parse(bodyText);
        assert.equal(body.ok, false);
        assert.equal(body.capability, AGENTOS_DECISION_CAPABILITY);
        assert.equal(body.code, 'unsupported');
        assert.equal(body.status, 'unavailable');
        assert.equal(body.requestId, id);
        assert.equal(body.reason, AGENTOS_DECISION_UNSUPPORTED_REASON);
        assert.equal(body.handoff, AGENTOS_DECISION_HANDOFF);
        assert.ok(String(body.error).includes(AGENTOS_DECISION_UNSUPPORTED_REASON));
        assert.ok(String(body.error).includes(AGENTOS_DECISION_HANDOFF));
        assert.equal(stub.calls, 0, 'old /api/attention/decisions must never be contacted');
        assert.equal(resolutionsFor(seeded.ledgerPath, id).length, 0, 'fail-closed must not append submitted/succeeded/failed');
        assert.notEqual(terminalStates(new Ledger(seeded.ledgerPath).all()).get(id), 'resolved');
        const inbox: any = await (await fetch(ui.url + 'api/inbox')).json();
        const item = inbox.items.find((x: any) => x.id === id);
        assert.ok(item, 'fail-closed keeps the request visible');
        assert.equal(item.pendingAction, undefined);
        assert.equal(item.pendingUnavailable?.dispatchId, 'd-int');
      } finally { await ui.close(); }
    } finally {
      await stub.close();
      for (const key of OLD_ENV_KEYS) {
        const value = previous.get(key);
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
}


test('AgentOS json_array ingest stays read-only: only interrupted rows become requests, payload sanitized', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-ingest-'));
  const inboxPath = join(dir, 'inbox.json');
  writeFileSync(inboxPath, JSON.stringify([
    { dispatchId: 'd-int', objective: 'Resume interrupted dispatch', status: 'interrupted', lastAttemptAt: 't1', instruction: 'TOP-SECRET-INSTRUCTION', capsule: { secret: 'CAPSULE-SECRET' } },
    { dispatchId: 'd-pend', objective: 'pending row', status: 'pending', lastAttemptAt: 't1' },
    { dispatchId: 'd-res', objective: 'resuming row', status: 'resuming', lastAttemptAt: 't1' },
  ]));
  const cfg = { adapter: 'json_array' as const, key: 'dispatchId', fields: { summary: 'objective', status: 'status' } };
  const first = readJsonArray('agentos', inboxPath, cfg, { items: {}, lines: {} }, { backfill: true });
  assert.equal(first.requests.length, 1, 'pending/resuming rows are transient and must not be ingested');
  const req = first.requests[0];
  assert.equal(req.source, 'agentos');
  assert.deepEqual(req.sourceRef, { dispatchId: 'd-int', status: 'interrupted' });
  assert.equal(JSON.stringify(req).includes('TOP-SECRET-INSTRUCTION'), false, 'instruction must not leak into the request');
  assert.equal(JSON.stringify(req).includes('CAPSULE-SECRET'), false, 'capsule must not leak into the request');

  // interrupted -> resuming (not ingested) -> interrupted with a new attempt version (ingested again)
  writeFileSync(inboxPath, JSON.stringify([{ dispatchId: 'd-int', objective: 'flow', status: 'resuming', lastAttemptAt: 't2' }]));
  const mid = readJsonArray('agentos', inboxPath, cfg, first.cursor);
  assert.equal(mid.requests.length, 0);
  writeFileSync(inboxPath, JSON.stringify([{ dispatchId: 'd-int', objective: 'flow', status: 'interrupted', lastAttemptAt: 't3' }]));
  const back = readJsonArray('agentos', inboxPath, cfg, mid.cursor);
  assert.equal(back.requests.length, 1);
  assert.deepEqual(back.requests[0].sourceRef, { dispatchId: 'd-int', status: 'interrupted' });
});

test('daemon e2e: AgentOS sourceRef -> read-only pendingUnavailable handoff; actionGrants do not execute anything', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-daemon-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  const inboxPath = join(dir, 'inbox.json');
  writeFileSync(framePath, AUTONOMOUS_FRAME);
  writeFileSync(inboxPath, JSON.stringify([
    { dispatchId: 'd-e2e', taskId: 't1', objective: 'Resume e2e dispatch', status: 'interrupted', lastAttemptAt: '2026-12-15T09:00:00.000Z', instruction: 'TOP-SECRET-INSTRUCTION', capsule: { secret: 'CAPSULE-SECRET' } },
    { dispatchId: 'd-e2e-pending', taskId: 't2', objective: 'not interrupted pending', status: 'pending', lastAttemptAt: '2026-12-15T09:00:00.000Z' },
    { dispatchId: 'd-e2e-resuming', taskId: 't3', objective: 'not interrupted resuming', status: 'resuming', lastAttemptAt: '2026-12-15T09:00:00.000Z' },
  ]));
  writeFileSync(sourcesPath, [
    'version: 1', 'sources:', '  agentos:', '    enabled: true', '    consentAt: 2026-12-15T00:00:00.000Z',
    '    mode: read_only', '    paths:', '      - ' + JSON.stringify(inboxPath), '    backfill: true',
    '    adapter: json_array', '    key: dispatchId', '    fields:', '      summary: objective', '      status: status', '',
  ].join('\n'));
  const envKeys = ['HOZO_ATTENTION_DIR'] as const;
  const previous = new Map<string, string | undefined>();
  for (const key of envKeys) previous.set(key, process.env[key]);
  process.env.HOZO_ATTENTION_DIR = dir;
  let daemon: Awaited<ReturnType<typeof startAttentionDaemon>> | undefined;
  try {
    daemon = await startAttentionDaemon({
      token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath, cursorPath: join(dir, 'sources-state.json'),
      heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
      config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false }, uiPort: 0,
    });
    assert.ok(daemon.ui, 'daemon ui should start');
    const html = await (await fetch(daemon.ui!.url)).text();
    const tokenMatch = /<meta name="hozo-token" content="([^"]+)">/.exec(html);
    assert.ok(tokenMatch, 'ui token');
    const headers = { 'content-type': 'application/json', 'x-hozo-token': tokenMatch![1] };
    const item = await waitFor(async () => {
      const j: any = await (await fetch(daemon!.ui!.url + 'api/inbox')).json();
      return j.items.find((x: any) => x.id === 'agentos:d-e2e:interrupted');
    }, 'daemon-ingested interrupted agentos item');
    assert.equal(item.pendingAction, undefined, 'no buttons for a source with no writeback');
    assert.equal(item.pendingUnavailable?.handoff, AGENTOS_DECISION_HANDOFF);
    assert.equal(item.pendingUnavailable?.dispatchId, 'd-e2e');
    const all = await waitFor(() => {
      const evs = new Ledger(ledgerPath).all();
      return evs.some((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === 'agentos:d-e2e:interrupted') ? evs : undefined;
    }, 'interrupted agentos item ingested');
    assert.deepEqual([...new Set(all.filter((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.source === 'agentos').map(e => e.request.sourceRef?.dispatchId))], ['d-e2e'], 'pending/resuming rows are transient and must not be ingested as attention requests');
    const received = all.find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === 'agentos:d-e2e:interrupted')!;
    assert.deepEqual(received.request.sourceRef, { dispatchId: 'd-e2e', status: 'interrupted' });
    assert.equal(JSON.stringify(received.request).includes('TOP-SECRET-INSTRUCTION'), false, 'instruction must not leak into ledger');
    assert.equal(JSON.stringify(received.request).includes('CAPSULE-SECRET'), false, 'capsule must not leak into ledger');
    assert.deepEqual(agentosInterruptedRequests(all).map(x => x.id), ['agentos:d-e2e:interrupted']);
    assert.equal(hasUsableBoundedActGrant(loadFrame(framePath)), false, 'agentos.decision is not a bounded_act capability');
    await delay(120);
    assert.equal(resolutionsFor(ledgerPath).length, 0, 'actionGrants must not auto-execute an AgentOS decision');
    const inbox: any = await (await fetch(daemon.ui!.url + 'api/inbox')).json();
    assert.equal(inbox.channels.agentos.available, false);
    assert.equal(inbox.items.find((x: any) => x.id === item.id).pendingAction, undefined);
    const res = await fetch(daemon.ui!.url + 'api/resolution', { method: 'POST', headers, body: JSON.stringify({ requestId: item.id, verb: 'resume' }) });
    const text = await res.text();
    assert.equal(res.status, 503, text);
    assert.equal(JSON.parse(text).code, 'unsupported');
    assert.equal(resolutionsFor(ledgerPath).length, 0, 'the failed-closed API call writes no resolution');
    const after: any = await (await fetch(daemon.ui!.url + 'api/inbox')).json();
    assert.ok(after.items.find((x: any) => x.id === item.id), 'the read-only handoff item stays visible');
  } finally {
    await daemon?.close();
    for (const key of envKeys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
test('gating: pending/resuming AgentOS rows are never handoff candidates', () => {
  for (const status of ['pending', 'resuming', 'completed', 'failed']) {
    assert.deepEqual(agentosInterruptedRequests([requestEvent('agentos:x:' + status, 'x', status)]), [], status);
  }
});

test('gating: a newer non-interrupted status for the same dispatch supersedes the interrupted row', () => {
  const events = [requestEvent('agentos:d:interrupted', 'd', 'interrupted'), requestEvent('agentos:d:pending', 'd', 'pending')];
  assert.deepEqual(agentosInterruptedRequests(events), []);
});

test('gating: a legacy succeeded writeback no longer yields a handoff candidate', () => {
  const events = [requestEvent('agentos:d:interrupted', 'd', 'interrupted'), resolutionEvent('agentos:d:interrupted', 'succeeded')];
  assert.deepEqual(agentosInterruptedRequests(events), []);
});

test('gating: a legacy failed/timeout writeback still yields a read-only handoff candidate', () => {
  for (const status of ['failed', 'timeout'] as const) {
    const events = [requestEvent('agentos:d:interrupted', 'd', 'interrupted'), resolutionEvent('agentos:d:interrupted', status)];
    assert.deepEqual(agentosInterruptedRequests(events), [{ id: 'agentos:d:interrupted', dispatchId: 'd' }], status);
  }
});

test('gating: other sources and unresolved sourceRefs never become AgentOS handoff candidates', () => {
  const other = requestEvent('other:d:interrupted', 'd', 'interrupted', 'other');
  const bare: Extract<LedgerEvent, { kind: 'request_received' }> = { kind: 'request_received', at: 't', request: { id: 'agentos:noref', source: 'agentos', summary: 's', class: 'decide', priority: 2 } };
  assert.deepEqual(agentosInterruptedRequests([other, bare]), []);
});

test('agentosSourceRef rejects empty dispatchId or status', () => {
  assert.equal(agentosSourceRef({ id: 'x', source: 'agentos', summary: 's', class: 'decide', priority: 2, sourceRef: { dispatchId: ' ', status: 'interrupted' } }), null);
  assert.equal(agentosSourceRef({ id: 'x', source: 'agentos', summary: 's', class: 'decide', priority: 2, sourceRef: { dispatchId: 'd', status: '' } }), null);
});

test('agentosChannelStatus: a disabled or missing source stays unavailable with the same truthful reason', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-status-'));
  const disabledPath = join(dir, 'sources.yaml');
  writeFileSync(disabledPath, 'version: 1\nsources:\n  agentos:\n    enabled: false\n    consentAt: null\n    mode: read_only\n    paths: []\n');
  const disabled = agentosChannelStatus(disabledPath);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.available, false);
  assert.equal(disabled.reason, AGENTOS_DECISION_UNSUPPORTED_REASON);
  assert.equal(disabled.handoff, AGENTOS_DECISION_HANDOFF);
  const missing = agentosChannelStatus(join(dir, 'nope.yaml'));
  assert.equal(missing.enabled, false);
  assert.equal(missing.available, false);
});

test('agentosChannelStatus: malformed sources never make the channel available', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-badsrc-'));
  const badPath = join(dir, 'sources.yaml');
  writeFileSync(badPath, 'version: 1\nsources: [not-valid-for-loadSources\n');
  const st = agentosChannelStatus(badPath);
  assert.equal(st.available, false);
  assert.equal(st.reason, AGENTOS_DECISION_UNSUPPORTED_REASON);
});

test('agentosChannelStatus: a partial old env configuration still cannot enable writeback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-partial-'));
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  agentos:\n    enabled: true\n    paths: []\n');
  const prev = process.env.HOZO_AGENTOS_ATTENTION_TOKEN;
  try {
    process.env.HOZO_AGENTOS_ATTENTION_TOKEN = 'stale';
    const st = agentosChannelStatus(sourcesPath);
    assert.equal(st.enabled, true);
    assert.equal(st.available, false);
  } finally {
    if (prev === undefined) delete process.env.HOZO_AGENTOS_ATTENTION_TOKEN; else process.env.HOZO_AGENTOS_ATTENTION_TOKEN = prev;
  }
});

test('statusPayload reports the AgentOS channel unavailable without trusting env', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-payload-'));
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  agentos:\n    enabled: true\n    paths: []\n');
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const payload: any = statusPayload(ledger, join(dir, 'frame.md'), join(dir, 'hb.json'), sourcesPath);
  assert.equal(payload.channels.agentos.enabled, true);
  assert.equal(payload.channels.agentos.available, false);
  assert.equal(payload.channels.agentos.reason, AGENTOS_DECISION_UNSUPPORTED_REASON);
  assert.equal(payload.channels.agentos.handoff, AGENTOS_DECISION_HANDOFF);
});

test('pendingUnavailableViewMap: interrupted AgentOS rows get the handoff note with dispatchId; broker pending ids are skipped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-map-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  ledger.append(requestEvent('agentos:d1:interrupted', 'd1', 'interrupted'));
  ledger.append(requestEvent('agentos:d2:pending', 'd2', 'pending'));
  const channel = agentosChannelStatus(join(dir, 'missing.yaml'));
  const broker = new DshApprovalBroker();
  const lease = broker.open('agentos:d1:interrupted');
  assert.ok(lease);
  try {
    assert.equal(pendingUnavailableViewMap(ledger, broker, channel).has('agentos:d1:interrupted'), false);
  } finally { lease.cancel(); }
  const map = pendingUnavailableViewMap(ledger, broker, channel);
  assert.deepEqual(map.get('agentos:d1:interrupted'), { capability: 'agentos.decision', reason: AGENTOS_DECISION_UNSUPPORTED_REASON, handoff: AGENTOS_DECISION_HANDOFF, dispatchId: 'd1' });
  assert.equal(map.has('agentos:d2:pending'), false);
});

test('pendingUnavailableViewMap: a source-disabled channel still renders the read-only handoff note', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-map2-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  ledger.append(requestEvent('agentos:d1:interrupted', 'd1', 'interrupted'));
  ledger.append(requestEvent('agentos:d2:interrupted', 'd2', 'interrupted'));
  ledger.append(resolutionEvent('agentos:d2:interrupted', 'succeeded'));
  const channel = agentosChannelStatus(join(dir, 'missing.yaml'));
  assert.equal(channel.enabled, false);
  const map = pendingUnavailableViewMap(ledger, undefined, channel);
  assert.deepEqual([...map.keys()], ['agentos:d1:interrupted']);
  assert.equal(map.get('agentos:d1:interrupted')?.handoff, AGENTOS_DECISION_HANDOFF);
});

test('pendingViewMap only projects live broker decisions (DSH); ledger-derived AgentOS actions never appear', () => {
  const broker = new DshApprovalBroker();
  assert.equal(pendingViewMap(broker).size, 0);
  const lease = broker.open('dsh-approval-1', 'dsh.approval');
  assert.ok(lease);
  try {
    const views = pendingViewMap(broker);
    assert.equal(views.get('dsh-approval-1')?.capability, 'dsh.approval');
    assert.equal(views.size, 1);
  } finally { lease.cancel(); }
  assert.equal(pendingViewMap(undefined).size, 0);
});

test('AgentOS fail-closed applies to a non-interrupted AgentOS ledger row too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-fc-pending-'));
  const seeded = await seedLedger(dir, [{ dispatchId: 'd-pend', status: 'pending' }]);
  const ui = await startUiServer({ port: 0, ledgerPath: seeded.ledgerPath, framePath: seeded.framePath, workspace: join(dir, 'ws'), token: UI_TOKEN });
  try {
    const id = 'agentos:d-pend:pending';
    const res = await fetch(ui.url + 'api/resolution', { method: 'POST', headers: UI_HEADERS, body: JSON.stringify({ requestId: id, verb: 'resume' }) });
    assert.equal(res.status, 503);
    assert.equal((await res.json() as any).code, 'unsupported');
    assert.equal(resolutionsFor(seeded.ledgerPath, id).length, 0);
  } finally { await ui.close(); }
});

test('AgentOS request without sourceRef is still refused by source (fail-closed)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-fc-noref-'));
  const framePath = join(dir, 'frame.md');
  writeFileSync(framePath, FRAME);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  ledger.append({ kind: 'request_received', at: 't', request: { id: 'agentos:bare', source: 'agentos', summary: 'bare', class: 'decide', priority: 2 } });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath, workspace: join(dir, 'ws'), token: UI_TOKEN });
  try {
    const res = await fetch(ui.url + 'api/resolution', { method: 'POST', headers: UI_HEADERS, body: JSON.stringify({ requestId: 'agentos:bare', verb: 'resume' }) });
    assert.equal(res.status, 503);
    assert.equal(resolutionsFor(ledger.filePath).length, 0);
  } finally { await ui.close(); }
});

test('/api/resolution: unknown request is 404 while a live DSH broker approval still resolves', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-agentos-broker-'));
  const seeded = await seedLedger(dir, []);
  const broker = new DshApprovalBroker();
  const lease = broker.open('dsh-approval-1', 'dsh.approval');
  assert.ok(lease);
  const ui = await startUiServer({ port: 0, ledgerPath: seeded.ledgerPath, framePath: seeded.framePath, workspace: join(dir, 'ws'), token: UI_TOKEN, dshApprovalBroker: broker });
  try {
    const unknown = await fetch(ui.url + 'api/resolution', { method: 'POST', headers: UI_HEADERS, body: JSON.stringify({ requestId: 'nope', verb: 'resume' }) });
    assert.equal(unknown.status, 404);
    const ok = await fetch(ui.url + 'api/resolution', { method: 'POST', headers: UI_HEADERS, body: JSON.stringify({ requestId: 'dsh-approval-1', verb: 'allow_once' }) });
    const body: any = await ok.json();
    assert.equal(ok.status, 200);
    assert.equal(body.outcome, 'allowed-once');
  } finally { lease.cancel(); await ui.close(); }
});
