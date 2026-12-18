import { useReadyTestModel } from './test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from './ledger.js';
import { startAttentionDaemon, type DaemonConfig } from './daemon.js';
import { surfacePayload } from './ui-read-model.js';
import type { JudgeSnapshot } from './core/types.js';

const frame = [
  '# frame', '', '```yaml',
  'domain: work', 'version: 1', 'status: active', 'todo: []', 'never: ["never-match"]',
  'goal:', '  - { id: g1, text: "daemon goal", doneWhen: "daemon done" }', 'outOfScope: []',
  'windows:', '  - { id: w1, start: "09:30", end: "11:00", depth: deep }', 'priorityRules: []',
  'budget: { deepPerDay: 6, glancePerDay: 20, interruptionsPerHour: 3 }', 'policies: [P-ATTN-02, P-ATTN-03, P-ATTN-06]', 'autonomy: { level: 2 }', '```', '',
].join('\n');

const fake: JudgeSnapshot = {
  class: 'decide', priority: 2, kind: 'decision',
  v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 },
  form: 'defer', rationale: 'fake',
};



test('disabled generic source is not pulled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-generic-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  const inbox = join(dir, 'inbox.json');
  writeFileSync(inbox, JSON.stringify([{ dispatchId: 'd-off', objective: 'should not pull', status: 'open' }]));
  writeFileSync(framePath, frame);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  agentos:\n    enabled: false\n    adapter: json_array\n    key: dispatchId\n    fields: {summary: objective, status: status}\n    paths: [' + JSON.stringify(inbox) + ']\n');
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false },
  });
  try {
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(new Ledger(ledgerPath).all().length, 0);
  } finally {
    await daemon.close();
  }
});
test('disabled source hook is ignored', async () => {
  const dir = mkdtempSync(join(tmpdir(), "hozo-daemon-disabled-"));
  const framePath = join(dir, "frame.md");
  const ledgerPath = join(dir, "ledger.jsonl");
  const sourcesPath = join(dir, "sources.yaml");
  writeFileSync(framePath, frame);
  writeFileSync(sourcesPath, "version: 1\nsources: {}\n");
  const config: DaemonConfig = {
    intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true,
  };
  const daemon = await startAttentionDaemon({
    token: "t", port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, "daemon.json"), spoolPath: join(dir, "retry.jsonl"), config,
    judgeFn: async () => fake,
  });
  try {
    const res = await fetch(daemon.handle.url, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ hook_event_name: "PermissionRequest", session_id: "s", tool_name: "Bash", tool_input: { command: "ls" } }),
    });
    assert.equal(res.status, 200);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(new Ledger(ledgerPath).all().length, 0);
  } finally {
    await daemon.close();
  }
});
test('daemon applies judge and appends one revised allocation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-judge-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, frame);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n');
  const config: DaemonConfig = {
    intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true,
  };
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'), config,
    judgeFn: async () => fake,
  });
  try {
    const res = await fetch(daemon.handle.url, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ hook_event_name: 'Notification', session_id: 's', message: '请判断是否上线' }),
    });
    assert.equal(res.status, 200);

    let events: ReturnType<Ledger['all']> = [];
    for (let i = 0; i < 40; i++) {
      events = new Ledger(ledgerPath).all();
      if (events.some(e => e.kind === 'judge')) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    events = new Ledger(ledgerPath).all();
    const judged = events.filter(e => e.kind === 'judge');
    assert.equal(judged.length, 1);
    const dEvent = events.filter(e => e.kind === 'distinction').at(-1);
    assert.ok(dEvent && dEvent.kind === 'distinction');
    if (dEvent && dEvent.kind === 'distinction') {
      assert.equal(dEvent.distinction.judge?.rationale, 'fake');
      assert.ok(dEvent.distinction.cutJ?.basis.includes('judge'));
      assert.ok(dEvent.distinction.cutJ?.refs?.some(ref => ref.startsWith('judge:')));
    }
    assert.equal(judged[0].kind === 'judge' ? judged[0].judged.form : '', 'defer');
    const allocations = events
      .filter(e => e.kind === 'allocation')
      .map(e => e.kind === 'allocation' ? e.allocation : null)
      .filter((a): a is NonNullable<typeof a> => a !== null);
    assert.equal(allocations.length, 2);
    assert.equal(allocations[1].revision, 2);
    assert.equal(allocations[1].form, 'defer');
  } finally {
    await daemon.close();
  }
});

test('daemon judge escape hits are persisted for trace/report', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-judge-escape-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, frame);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n');
  const config: DaemonConfig = { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true };
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'), config,
    judgeFn: async () => ({ ...fake, priority: 1 }),
  });
  try {
    const res = await fetch(daemon.handle.url, {
      method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ hook_event_name: 'Notification', session_id: 's', message: '是否上线？' }),
    });
    assert.equal(res.status, 200);
    let events: ReturnType<Ledger['all']> = [];
    for (let i = 0; i < 60; i++) {
      events = new Ledger(ledgerPath).all();
      if (events.some(e => e.kind === 'escapes')) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const escapeEvents = events.filter(e => e.kind === 'escapes');
    assert.ok(escapeEvents.length >= 2);
    const lastEscape = escapeEvents[escapeEvents.length - 1];
    assert.ok(lastEscape.kind === 'escapes' && lastEscape.hits.some(h => h.type === 'decision'));
    const allocs = events.filter(e => e.kind === 'allocation');
    assert.equal(allocs[allocs.length - 1].kind === 'allocation' ? allocs[allocs.length - 1].allocation.revision : 0, 2);
    assert.match(allocs[allocs.length - 1].kind === 'allocation' ? allocs[allocs.length - 1].allocation.reason : '', /escape/);
  } finally {
    await daemon.close();
  }
});

test('daemon reallocation writes empty escapes event to clear stale hits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-judge-clear-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, frame);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n');
  const config: DaemonConfig = { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true };
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'), config,
    judgeFn: async () => ({ ...fake, priority: 2, form: 'defer' }),
  });
  try {
    const res = await fetch(daemon.handle.url, {
      method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ hook_event_name: 'Notification', session_id: 's', message: '随便吧' }),
    });
    assert.equal(res.status, 200);
    let events: ReturnType<Ledger['all']> = [];
    for (let i = 0; i < 60; i++) {
      events = new Ledger(ledgerPath).all();
      if (events.some(e => e.kind === 'allocation' && e.allocation.revision === 2)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const escapes = events.filter(e => e.kind === 'escapes');
    assert.ok(escapes.length >= 2);
    const last = escapes[escapes.length - 1];
    assert.ok(last.kind === 'escapes' && last.hits.length === 0);
  } finally {
    await daemon.close();
  }
});

function prepareFake(counter: { calls: number }) {
  return {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {},
    doGenerate: async () => {
      counter.calls++;
      return { content: [{ type: 'text', text: '【结论】fake prepare' }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, warnings: [] };
    },
    doStream: async () => {
      counter.calls++;
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'text-start', id: '1' });
            controller.enqueue({ type: 'text-delta', id: '1', delta: '【结论】fake prepare' });
            controller.enqueue({ type: 'text-end', id: '1' });
            controller.enqueue({ type: 'finish', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } });
            controller.close();
          },
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
        rawResponse: { headers: {} },
      };
    },
  } as any;
}

const level0Frame = () => frame.replace('autonomy: { level: 2 }', 'autonomy: { level: 0 }');

test('daemon level0 ignores upgradePrepared (prepare_context gate)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-prep0-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, level0Frame());
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n');
  const counter = { calls: 0 };
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: true, judgeLlm: false },
    prepareModel: prepareFake(counter), prepareModelId: 'fake-prepare',
  });
  try {
    const res = await fetch(daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify({ hook_event_name: 'Notification', session_id: 's', message: '是否上线？' }) });
    assert.equal(res.status, 200);
    await new Promise(resolve => setTimeout(resolve, 400));
    const kinds = new Ledger(ledgerPath).all().map(e => e.kind);
    assert.ok(kinds.includes('request_received'));
    assert.equal(kinds.filter(k => k === 'prepared').length, 0);
    assert.equal(counter.calls, 0);
  } finally { await daemon.close(); }
});

test('daemon level0 ignores upgradeJudged prepared (prepare_context gate)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-judgeprep0-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, level0Frame());
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n');
  const counter = { calls: 0 };
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: true, judgeLlm: true },
    judgeFn: async () => fake, prepareModel: prepareFake(counter), prepareModelId: 'fake-prepare',
  });
  try {
    const res = await fetch(daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify({ hook_event_name: 'Notification', session_id: 's', message: '是否上线？' }) });
    assert.equal(res.status, 200);
    let events: ReturnType<Ledger['all']> = [];
    for (let i = 0; i < 60; i++) {
      events = new Ledger(ledgerPath).all();
      if (events.some(e => e.kind === 'judge')) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await new Promise(resolve => setTimeout(resolve, 150));
    events = new Ledger(ledgerPath).all();
    assert.ok(events.some(e => e.kind === 'judge'));
    assert.equal(events.filter(e => e.kind === 'prepared').length, 0);
    assert.equal(counter.calls, 0);
  } finally { await daemon.close(); }
});


test('daemon judge reallocation records policy_hit for the low-risk policy it applied', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-judge-policy-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, frame);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n');
  const config: DaemonConfig = { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true };
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'), config,
    judgeFn: async () => ({ ...fake, class: 'outcome', priority: 1, form: 'defer' }),
  });
  try {
    const res = await fetch(daemon.handle.url, { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify({ hook_event_name: 'Notification', session_id: 's', message: '构建完成，测试结果全部通过。' }) });
    assert.equal(res.status, 200);
    let events: ReturnType<Ledger['all']> = [];
    for (let i = 0; i < 60; i++) {
      events = new Ledger(ledgerPath).all();
      if (events.some(e => e.kind === 'allocation' && e.allocation.revision === 2)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const lastAlloc = events.filter(e => e.kind === 'allocation').at(-1);
    assert.ok(lastAlloc && lastAlloc.kind === 'allocation');
    assert.equal(lastAlloc.kind === 'allocation' ? lastAlloc.allocation.disposition : '', 'absorb');
    assert.equal(lastAlloc.kind === 'allocation' ? lastAlloc.allocation.policyRef : '', 'P-ATTN-02');
    assert.ok(events.some(e => e.kind === 'policy_hit' && e.policyId === 'P-ATTN-02'));
  } finally { await daemon.close(); }
});

const burstFrame = frame.replace('policies: [P-ATTN-02, P-ATTN-03, P-ATTN-06]', 'policies: [P-ATTN-04]');
const burstSources = 'version: 1\nsources:\n  dsh:\n    enabled: true\n';

test('daemon delayed judge after DSH burst merge rebases and never overwrites the merged allocation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-burst-judge-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, burstFrame);
  writeFileSync(sourcesPath, burstSources);
  let releaseJudge: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { releaseJudge = resolve; });
  let judgeCalls = 0;
  const judged: JudgeSnapshot = {
    class: 'outcome', priority: 1, kind: 'status',
    v: { disagreement: 0.1, monitor: 0.2, option: 0.1, risk: 0.1 }, form: 'now', rationale: 'delayed judge for burst',
  };
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true },
    judgeFn: async () => { judgeCalls++; await gate; return judged; },
  });
  const dshUrl = daemon.handle.url.replace('/hook/claude', '/hook/dsh');
  const postTurn = (turn: number, text: string) => fetch(dshUrl, {
    method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'turn_end', session_id: 'session-burst', turn, reason: { kind: 'completed' }, text }),
  });
  try {
    assert.equal((await postTurn(1, 'AUDIT_RESULT: FALSIFIED first')).status, 200);
    for (let i = 0; i < 100 && judgeCalls === 0; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(judgeCalls, 1, 'judge for turn 1 is in flight');
    assert.equal((await postTurn(2, 'AUDIT_RESULT: VERIFIED latest')).status, 200);
    let events = new Ledger(ledgerPath).all();
    for (let i = 0; i < 100 && !events.some(e => e.kind === 'merge'); i++) { await new Promise(resolve => setTimeout(resolve, 25)); events = new Ledger(ledgerPath).all(); }
    assert.ok(events.some(e => e.kind === 'merge' && e.into === 'dsh:session-burst:turn_end:1'), 'turn 2 merged while the judge was pending');
    releaseJudge?.();
    for (let i = 0; i < 120 && !events.some(e => e.kind === 'allocation' && e.allocation.revision === 3); i++) { await new Promise(resolve => setTimeout(resolve, 25)); events = new Ledger(ledgerPath).all(); }
    await new Promise(resolve => setTimeout(resolve, 100));
    events = new Ledger(ledgerPath).all();
    const anchorAllocs = events.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes('dsh:session-burst:turn_end:1'));
    const latest = anchorAllocs[anchorAllocs.length - 1].allocation;
    assert.deepEqual(latest.requestIds, ['dsh:session-burst:turn_end:1', 'dsh:session-burst:turn_end:2'], 'delayed judge must not shrink the merged requestIds');
    assert.deepEqual(latest.mergedFrom, ['dsh:session-burst:turn_end:2']);
    assert.equal(latest.revision, 3, 'judge rebase takes the next revision after the burst merge');
    assert.equal(latest.disposition, 'accept');
    assert.ok(events.some(e => e.kind === 'judge' && e.requestId === 'dsh:session-burst:turn_end:1' && e.judged.rationale === 'delayed judge for burst'));
    const snapshots = events.filter((e): e is Extract<typeof e, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === 'dsh:session-burst:turn_end:1');
    assert.match(snapshots[snapshots.length - 1].request.summary, /VERIFIED latest/);
    const prepared = events.filter((e): e is Extract<typeof e, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === 'dsh:session-burst:turn_end:1');
    assert.match(prepared[prepared.length - 1].prepared.content, /VERIFIED latest/, 'no stale-summary prepared write after the judge commit');
    assert.ok(!prepared[prepared.length - 1].prepared.content.includes('FALSIFIED first'));
    const surface = surfacePayload(new Ledger(ledgerPath), undefined, new Date());
    const items = surface.groups.flatMap((g: any) => g.items);
    assert.equal(items.some((i: any) => i.bucket === 'needsRepair'), false, 'merged turn 2 is not orphaned into needsRepair');
    assert.equal(items.length, 1);
  } finally {
    releaseJudge?.();
    await daemon.close();
  }
});

// A genuine decision ask; only the LLM judge can classify it (no deterministic phrase guard exists).
const MERGED_ASK = '方案 A 和方案 B 你更倾向哪个？回一个字就行。';

test('DSH burst continuation after turn1 judged outcome rejudges the merged latest ask', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-burst-rejudge-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, autoBurstFrame);
  writeFileSync(sourcesPath, burstSources);
  let judgeCalls = 0;
  const seen: string[] = [];
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true },
    judgeFn: async (request) => {
      judgeCalls++; seen.push(request.summary);
      if (judgeCalls === 1) return { ...fake, class: 'outcome', priority: 1, kind: 'status', form: 'defer', rationale: 'turn1 plain result' };
      return { ...fake, class: 'decide', priority: 2, kind: 'decision', form: 'now', rationale: 'turn2 asks owner' };
    },
  });
  const dshUrl = daemon.handle.url.replace('/hook/claude', '/hook/dsh');
  const postTurn = (turn: number, text: string) => fetch(dshUrl, {
    method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'turn_end', session_id: 'session-burst-rejudge', turn, reason: { kind: 'completed' }, text }),
  });
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  try {
    assert.equal((await postTurn(1, '第一次结果汇报：所有检查通过。')).status, 200);
    let events: ReturnType<Ledger['all']> = [];
    for (let i = 0; i < 120; i++) { events = new Ledger(ledgerPath).all(); if (judgeCalls === 1 && events.some(e => e.kind === 'allocation' && e.allocation.revision === 2)) break; await sleep(25); }
    const afterFirst = events.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation');
    assert.equal(afterFirst[afterFirst.length - 1].allocation.disposition, 'absorb', 'turn1 judge verdict is outcome/absorb');
    assert.equal(judgeCalls, 1);
    assert.match(seen[0], /第一次结果汇报/);
    assert.equal((await postTurn(2, MERGED_ASK)).status, 200);
    for (let i = 0; i < 180; i++) { events = new Ledger(ledgerPath).all(); if (events.some(e => e.kind === 'allocation' && e.allocation.revision === 4)) break; await sleep(25); }
    await sleep(150);
    events = new Ledger(ledgerPath).all();
    assert.ok(events.some(e => e.kind === 'merge' && e.into === 'dsh:session-burst-rejudge:turn_end:1'), 'turn2 asks merged into the absorb anchor');
    assert.equal(judgeCalls, 2, 'merged latest ask triggered exactly one follow-up judge');
    assert.equal(seen.length, 2);
    assert.match(seen[1], /方案 A 和方案 B/, 'follow-up judge sees the merged latest text');
    const judgeEvents = events.filter((e): e is Extract<typeof e, { kind: 'judge' }> => e.kind === 'judge');
    assert.equal(judgeEvents.length, 2);
    assert.equal(judgeEvents[1].judged.rationale, 'turn2 asks owner');
    const anchorAllocs = events.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes('dsh:session-burst-rejudge:turn_end:1'));
    const latest = anchorAllocs[anchorAllocs.length - 1].allocation;
    assert.equal(latest.revision, 4);
    assert.equal(latest.disposition, 'accept');
    assert.equal(latest.form, 'now');
    assert.equal(latest.visibility, 'surfaced');
    assert.deepEqual(latest.requestIds, ['dsh:session-burst-rejudge:turn_end:1', 'dsh:session-burst-rejudge:turn_end:2']);
    assert.deepEqual(latest.mergedFrom, ['dsh:session-burst-rejudge:turn_end:2']);
    assert.match(latest.reason, /judge now/);
    assert.match(latest.reason, /DSH burst coalesce/);
    const surface = surfacePayload(new Ledger(ledgerPath), undefined, new Date());
    assert.equal(surface.groups.flatMap((g: any) => g.items).some((i: any) => i.bucket === 'handled'), false);
  } finally {
    await daemon.close();
  }
});

test('burst merge while turn1 judge is in flight returning outcome triggers one follow-up judge on the latest ask', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-burst-inflight-rejudge-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, autoBurstFrame);
  writeFileSync(sourcesPath, burstSources);
  let releaseFirst: (() => void) | undefined;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  let judgeCalls = 0;
  const seen: string[] = [];
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true },
    judgeFn: async (request) => {
      judgeCalls++; seen.push(request.summary);
      if (judgeCalls === 1) { await firstGate; return { ...fake, class: 'outcome', priority: 1, kind: 'status', form: 'defer', rationale: 'first judge outcome' }; }
      return { ...fake, class: 'decide', priority: 2, kind: 'decision', form: 'now', rationale: 'second judge sees ask' };
    },
  });
  const dshUrl = daemon.handle.url.replace('/hook/claude', '/hook/dsh');
  const postTurn = (turn: number, text: string) => fetch(dshUrl, {
    method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'turn_end', session_id: 'session-burst-inflight', turn, reason: { kind: 'completed' }, text }),
  });
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  try {
    assert.equal((await postTurn(1, '第一次结果汇报：所有检查通过。')).status, 200);
    for (let i = 0; i < 100 && judgeCalls === 0; i++) await sleep(25);
    assert.equal(judgeCalls, 1);
    assert.equal((await postTurn(2, MERGED_ASK)).status, 200);
    let events: ReturnType<Ledger['all']> = [];
    for (let i = 0; i < 100 && !events.some(e => e.kind === 'merge'); i++) { await sleep(25); events = new Ledger(ledgerPath).all(); }
    assert.ok(events.some(e => e.kind === 'merge' && e.into === 'dsh:session-burst-inflight:turn_end:1'));
    assert.equal(judgeCalls, 1, 'no duplicate judge call while the first judge is still in flight');
    releaseFirst?.();
    for (let i = 0; i < 200 && judgeCalls < 2; i++) await sleep(25);
    for (let i = 0; i < 160 && !events.some(e => e.kind === 'allocation' && e.allocation.revision === 4); i++) { await sleep(25); events = new Ledger(ledgerPath).all(); }
    await sleep(150);
    events = new Ledger(ledgerPath).all();
    assert.equal(judgeCalls, 2, 'exactly one follow-up judge after the in-flight outcome result');
    assert.match(seen[1], /方案 A 和方案 B/);
    const judgeEvents = events.filter((e): e is Extract<typeof e, { kind: 'judge' }> => e.kind === 'judge');
    assert.equal(judgeEvents.length, 2);
    assert.equal(judgeEvents[0].judged.rationale, 'first judge outcome');
    assert.equal(judgeEvents[1].judged.rationale, 'second judge sees ask');
    const anchorAllocs = events.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes('dsh:session-burst-inflight:turn_end:1'));
    const latest = anchorAllocs[anchorAllocs.length - 1].allocation;
    assert.equal(latest.revision, 4);
    assert.equal(latest.disposition, 'accept');
    assert.deepEqual(latest.requestIds, ['dsh:session-burst-inflight:turn_end:1', 'dsh:session-burst-inflight:turn_end:2']);
    assert.deepEqual(latest.mergedFrom, ['dsh:session-burst-inflight:turn_end:2']);
    assert.match(latest.reason, /judge now/);
    assert.match(latest.reason, /DSH burst coalesce/);
  } finally {
    releaseFirst?.();
    await daemon.close();
  }
});

test('burst merge after turn1 judge throws is judged on the merged latest ask', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-burst-failed-rejudge-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, autoBurstFrame);
  writeFileSync(sourcesPath, burstSources);
  let judgeCalls = 0;
  const seen: string[] = [];
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true },
    judgeFn: async (request) => {
      judgeCalls++; seen.push(request.summary);
      if (judgeCalls === 1) throw new Error('turn1 judge boom');
      return { ...fake, class: 'decide', priority: 2, kind: 'decision', form: 'now', rationale: 'turn2 judge after failure' };
    },
  });
  const dshUrl = daemon.handle.url.replace('/hook/claude', '/hook/dsh');
  const postTurn = (turn: number, text: string) => fetch(dshUrl, {
    method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'turn_end', session_id: 'session-burst-failed', turn, reason: { kind: 'completed' }, text }),
  });
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  try {
    assert.equal((await postTurn(1, '第一次结果汇报：所有检查通过。')).status, 200);
    for (let i = 0; i < 100 && judgeCalls === 0; i++) await sleep(25);
    let events: ReturnType<Ledger['all']> = [];
    for (let i = 0; i < 100 && !events.some(e => e.kind === 'allocation'); i++) { await sleep(25); events = new Ledger(ledgerPath).all(); }
    await sleep(100);
    assert.equal(judgeCalls, 1);
    assert.equal((await postTurn(2, MERGED_ASK)).status, 200);
    for (let i = 0; i < 220 && judgeCalls < 2; i++) await sleep(25);
    for (let i = 0; i < 120 && !events.some(e => e.kind === 'allocation' && e.allocation.revision === 3); i++) { await sleep(25); events = new Ledger(ledgerPath).all(); }
    await sleep(150);
    events = new Ledger(ledgerPath).all();
    assert.ok(events.some(e => e.kind === 'merge' && e.into === 'dsh:session-burst-failed:turn_end:1'));
    assert.equal(judgeCalls, 2);
    assert.match(seen[1], /方案 A 和方案 B/);
    const judgeEvents = events.filter((e): e is Extract<typeof e, { kind: 'judge' }> => e.kind === 'judge');
    assert.equal(judgeEvents.length, 1, 'failed turn1 judge wrote no judge event; turn2 judge did');
    assert.equal(judgeEvents[0].judged.rationale, 'turn2 judge after failure');
    const anchorAllocs = events.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes('dsh:session-burst-failed:turn_end:1'));
    const latest = anchorAllocs[anchorAllocs.length - 1].allocation;
    assert.equal(latest.revision, 3);
    assert.equal(latest.disposition, 'accept');
    assert.deepEqual(latest.requestIds, ['dsh:session-burst-failed:turn_end:1', 'dsh:session-burst-failed:turn_end:2']);
    assert.deepEqual(latest.mergedFrom, ['dsh:session-burst-failed:turn_end:2']);
    assert.match(latest.reason, /judge now/);
    assert.match(latest.reason, /DSH burst coalesce/);
  } finally {
    await daemon.close();
  }
});

test('daemon delayed LLM prepare after DSH burst merge recomputes for latest summary and never writes stale prepared', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-burst-prepare-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, burstFrame);
  writeFileSync(sourcesPath, burstSources);
  let releasePrepare: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { releasePrepare = resolve; });
  const prompts: string[] = [];
  const slowPrepare = {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {},
    doGenerate: async (options: any) => {
      prompts.push(JSON.stringify(options));
      await gate;
      return { content: [{ type: 'text', text: '【结论】llm prepare' }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, warnings: [] };
    },
    doStream: async (options: any) => {
      prompts.push(JSON.stringify(options));
      await gate;
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'text-start', id: '1' });
            controller.enqueue({ type: 'text-delta', id: '1', delta: '【结论】llm prepare' });
            controller.enqueue({ type: 'text-end', id: '1' });
            controller.enqueue({ type: 'finish', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } });
            controller.close();
          },
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
        rawResponse: { headers: {} },
      };
    },
  } as any;
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: true, judgeLlm: false },
    prepareModel: slowPrepare, prepareModelId: 'fake-prepare',
  });
  const dshUrl = daemon.handle.url.replace('/hook/claude', '/hook/dsh');
  const postTurn = (turn: number, text: string) => fetch(dshUrl, {
    method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'turn_end', session_id: 'session-prepare', turn, reason: { kind: 'completed' }, text }),
  });
  try {
    assert.equal((await postTurn(1, 'first summary alpha')).status, 200);
    for (let i = 0; i < 100 && prompts.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(prompts.length >= 1, 'LLM prepare for turn 1 is in flight');
    assert.equal((await postTurn(2, 'second summary beta')).status, 200);
    let events = new Ledger(ledgerPath).all();
    for (let i = 0; i < 100 && !events.some(e => e.kind === 'merge'); i++) { await new Promise(resolve => setTimeout(resolve, 25)); events = new Ledger(ledgerPath).all(); }
    assert.ok(events.some(e => e.kind === 'merge' && e.into === 'dsh:session-prepare:turn_end:1'));
    releasePrepare?.();
    for (let i = 0; i < 160 && !events.some(e => e.kind === 'prepared' && e.prepared.engine === 'llm'); i++) { await new Promise(resolve => setTimeout(resolve, 25)); events = new Ledger(ledgerPath).all(); }
    await new Promise(resolve => setTimeout(resolve, 100));
    events = new Ledger(ledgerPath).all();
    const prepared = events.filter((e): e is Extract<typeof e, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === 'dsh:session-prepare:turn_end:1');
    const last = prepared[prepared.length - 1];
    assert.equal(last.prepared.engine, 'llm');
    assert.match(last.prepared.content, /llm prepare/);
    assert.ok(prompts.some(p => p.includes('second summary beta')), 'LLM prepare was recomputed for the merged latest summary');
    const anchorSnapshots = events.filter((e): e is Extract<typeof e, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === 'dsh:session-prepare:turn_end:1');
    assert.match(anchorSnapshots[anchorSnapshots.length - 1].request.summary, /second summary beta/);
    const allocations = events.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes('dsh:session-prepare:turn_end:1'));
    const latest = allocations[allocations.length - 1].allocation;
    assert.deepEqual(latest.requestIds, ['dsh:session-prepare:turn_end:1', 'dsh:session-prepare:turn_end:2']);
  } finally {
    releasePrepare?.();
    await daemon.close();
  }
});

test('daemon presents an unjudged outcome to the human, then applies the LLM judge verdict', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-absorb-judge-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, frame);
  writeFileSync(sourcesPath, burstSources);
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true },
    judgeFn: async () => ({ ...fake, class: 'decide', priority: 2, kind: 'decision', form: 'now', rationale: 'owner acceptance ask' }),
  });
  const dshUrl = daemon.handle.url.replace('/hook/claude', '/hook/dsh');
  try {
    const res = await fetch(dshUrl, {
      method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'turn_end', session_id: 'session-absorb-judge', turn: 1, reason: { kind: 'completed' }, text: '本轮结果汇报：最终修复版已安装，测试通过。' }),
    });
    assert.equal(res.status, 200);
    let events: ReturnType<Ledger['all']> = [];
    for (let i = 0; i < 120; i++) {
      events = new Ledger(ledgerPath).all();
      if (events.some(e => e.kind === 'judge') && events.some(e => e.kind === 'allocation' && e.allocation.revision === 2)) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    events = new Ledger(ledgerPath).all();
    const allocations = events.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation').map(e => e.allocation);
    assert.ok(allocations.length >= 2, 'unjudged allocation + judged reallocation');
    const first = allocations[0];
    assert.equal(first.disposition, 'accept', 'rule routing must not auto-absorb an outcome without an LLM judge');
    assert.equal(first.reason, 'outcome unjudged: present for human');
    assert.equal(first.autonomy, undefined, 'low_risk_decide was not exercised without a judge');
    assert.equal(first.release, 'wait');
    assert.equal(first.visibility, 'surfaced');
    const judgeEvents = events.filter((e): e is Extract<typeof e, { kind: 'judge' }> => e.kind === 'judge');
    assert.equal(judgeEvents.length, 1, 'the LLM judge actually ran for the outcome');
    assert.equal(judgeEvents[0].judged.class, 'decide');
    const last = allocations[allocations.length - 1];
    assert.equal(last.revision, 2);
    assert.equal(last.disposition, 'accept');
    assert.equal(last.form, 'now');
    assert.equal(last.visibility, 'surfaced');
    assert.equal(last.reason, 'judge now');
  } finally {
    await daemon.close();
  }
});

test('DSH outcome without an LLM judge is presented to the human, not auto-absorbed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-absorb-guard-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, frame);
  writeFileSync(sourcesPath, burstSources);
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false },
  });
  const dshUrl = daemon.handle.url.replace('/hook/claude', '/hook/dsh');
  const text = '本轮无新变更。最终修复版已安装并通过 593/593 tests；Timeline 只剩 **N12 owner 最终验收** pending。\n\n等待你的实际体验结论：\n\n- **接受，Goal 完成**\n- **退回：具体 blocker / 使用反馈**\n\n收到明示前，Goal 保持 active，不标完成。';
  try {
    const res = await fetch(dshUrl, {
      method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'turn_end', session_id: 'session-guard', turn: 170, reason: { kind: 'completed' }, text }),
    });
    assert.equal(res.status, 200);
    let events: ReturnType<Ledger['all']> = [];
    for (let i = 0; i < 80; i++) {
      events = new Ledger(ledgerPath).all();
      if (events.some(e => e.kind === 'allocation')) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const alloc = events.find((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation')?.allocation;
    assert.ok(alloc, 'allocation written');
    assert.equal(alloc.disposition, 'accept');
    assert.equal(alloc.reason, 'outcome unjudged: present for human');
    assert.equal(alloc.visibility, 'surfaced');
    assert.equal(alloc.release, 'wait');
    assert.equal(alloc.form, 'now');
    const stored = events.find((e): e is Extract<typeof e, { kind: 'request_received' }> => e.kind === 'request_received');
    assert.equal(stored?.request.class, 'outcome', 'source class stays a weak prior; no deterministic reclassification');
    const surface = surfacePayload(new Ledger(ledgerPath), undefined, new Date());
    assert.equal(surface.groups.find((g: any) => g.id === 'handled')!.items.some((i: any) => i.id === alloc.requestIds[0]), false);
  } finally {
    await daemon.close();
  }
});

test('daemon trusts a configured LLM judge outcome verdict without any phrase override', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-absorb-guard2-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, frame);
  writeFileSync(sourcesPath, burstSources);
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true },
    judgeFn: async () => ({ ...fake, class: 'outcome', priority: 1, kind: 'status', form: 'defer', rationale: 'model thought report' }),
  });
  const dshUrl = daemon.handle.url.replace('/hook/claude', '/hook/dsh');
  try {
    const res = await fetch(dshUrl, {
      method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'turn_end', session_id: 'session-guard2', turn: 2, reason: { kind: 'completed' }, text: 'Goal blocked —— 等待 owner 最终验收。请确认接受或退回。' }),
    });
    assert.equal(res.status, 200);
    let events: ReturnType<Ledger['all']> = [];
    for (let i = 0; i < 120; i++) {
      events = new Ledger(ledgerPath).all();
      if (events.some(e => e.kind === 'judge') && events.some(e => e.kind === 'allocation' && e.allocation.revision === 2)) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    events = new Ledger(ledgerPath).all();
    const judgeEvent = events.find((e): e is Extract<typeof e, { kind: 'judge' }> => e.kind === 'judge');
    assert.ok(judgeEvent, 'judge ran');
    assert.equal(judgeEvent.judged.class, 'outcome', 'LLM verdict is trusted as-is');
    assert.equal(judgeEvent.judged.form, 'defer');
    const allocations = events.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation');
    const final = allocations[allocations.length - 1].allocation;
    assert.equal(final.revision, 2);
    assert.equal(final.disposition, 'absorb', 'judge=outcome authorizes low_risk_decide auto-absorb');
    assert.equal(final.visibility, 'absorbed');
    assert.equal(final.reason, 'outcome absorbed');
  } finally {
    await daemon.close();
  }
});

const autoBurstFrame = frame.replace('policies: [P-ATTN-02, P-ATTN-03, P-ATTN-06]', 'policies: [P-ATTN-02, P-ATTN-03, P-ATTN-04, P-ATTN-06]');

test('daemon delayed judge after an auto-absorbed DSH burst merge rebases and never overwrites the merged allocation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-absorb-burst-judge-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, autoBurstFrame);
  writeFileSync(sourcesPath, burstSources);
  let releaseJudge: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { releaseJudge = resolve; });
  let judgeCalls = 0;
  const judged: JudgeSnapshot = {
    class: 'decide', priority: 2, kind: 'decision',
    v: { disagreement: 0.3, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'delayed judge for absorbed burst',
  };
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true },
    judgeFn: async () => { judgeCalls++; await gate; return judged; },
  });
  const dshUrl = daemon.handle.url.replace('/hook/claude', '/hook/dsh');
  const postTurn = (turn: number, text: string) => fetch(dshUrl, {
    method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'turn_end', session_id: 'session-auto-burst', turn, reason: { kind: 'completed' }, text }),
  });
  try {
    assert.equal((await postTurn(1, '第一次结果汇报：所有检查通过。')).status, 200);
    for (let i = 0; i < 100 && judgeCalls === 0; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(judgeCalls, 1, 'judge for turn 1 is in flight');
    let events = new Ledger(ledgerPath).all();
    const initial = events.find((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation')?.allocation;
    assert.equal(initial?.disposition, 'accept', 'before the judge finishes, the outcome is safely with the human');
    assert.equal(initial?.reason, 'outcome unjudged: present for human');
    assert.equal(initial?.autonomy, undefined);
    assert.equal((await postTurn(2, '第二次结果汇报：仍未发现异常。')).status, 200);
    for (let i = 0; i < 100 && !events.some(e => e.kind === 'merge'); i++) { await new Promise(resolve => setTimeout(resolve, 25)); events = new Ledger(ledgerPath).all(); }
    assert.ok(events.some(e => e.kind === 'merge' && e.into === 'dsh:session-auto-burst:turn_end:1'), 'turn 2 merged while the judge was pending');
    assert.equal(judgeCalls, 1, 'the merged turn reuses the in-flight judge; no duplicate judge call');
    releaseJudge?.();
    for (let i = 0; i < 160 && !events.some(e => e.kind === 'allocation' && e.allocation.revision === 3); i++) { await new Promise(resolve => setTimeout(resolve, 25)); events = new Ledger(ledgerPath).all(); }
    await new Promise(resolve => setTimeout(resolve, 100));
    events = new Ledger(ledgerPath).all();
    const anchorAllocs = events.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes('dsh:session-auto-burst:turn_end:1'));
    const latest = anchorAllocs[anchorAllocs.length - 1].allocation;
    assert.deepEqual(latest.requestIds, ['dsh:session-auto-burst:turn_end:1', 'dsh:session-auto-burst:turn_end:2'], 'delayed judge must not shrink the merged requestIds');
    assert.deepEqual(latest.mergedFrom, ['dsh:session-auto-burst:turn_end:2']);
    assert.equal(latest.revision, 3, 'judge rebase takes the next revision after the burst merge');
    assert.equal(latest.disposition, 'accept');
    assert.equal(latest.form, 'now');
    assert.equal(latest.visibility, 'surfaced');
    assert.match(latest.reason, /judge now/);
    assert.match(latest.reason, /DSH burst coalesce/);
    assert.ok(events.some(e => e.kind === 'judge' && e.requestId === 'dsh:session-auto-burst:turn_end:1' && e.judged.rationale === 'delayed judge for absorbed burst'));
    const snapshots = events.filter((e): e is Extract<typeof e, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === 'dsh:session-auto-burst:turn_end:1');
    assert.match(snapshots[snapshots.length - 1].request.summary, /第二次结果汇报/);
    const prepared = events.filter((e): e is Extract<typeof e, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === 'dsh:session-auto-burst:turn_end:1');
    assert.match(prepared[prepared.length - 1].prepared.content, /第二次结果汇报/, 'prepared uses the merged latest summary, not the stale first turn');
    const surface = surfacePayload(new Ledger(ledgerPath), undefined, new Date());
    const items = surface.groups.flatMap((g: any) => g.items);
    assert.equal(items.some((i: any) => i.bucket === 'needsRepair'), false);
    assert.equal(items.some((i: any) => i.bucket === 'handled'), false, 'judged accept is no longer auto-handled');
    assert.equal(items.length, 1);
  } finally {
    releaseJudge?.();
    await daemon.close();
  }
});
