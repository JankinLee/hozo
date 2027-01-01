import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { useReadyTestModel } from '../test-ready-model.js';
import { startAttentionDaemon } from '../transport/daemon.js';
import { frameTemplate, writeFrame } from '../application/bootstrap.js';
import { frameReference, loadFrame, updateFrameContent } from '../application/frame.js';
import { ingestRequest } from '../application/ingest.js';
import { Ledger } from '../infrastructure/ledger.js';
import { heldState } from '../application/held.js';
import { evaluateHeldRequests } from '../application/held-runtime.js';
import { attachDistinction } from '../core/distinction.js';
import type { AttentionRequest, Frame, JudgeSnapshot } from '../core/types.js';

useReadyTestModel();

async function setup(seedHeld = true): Promise<{ seedHeld: boolean; dir: string; framePath: string; ledgerPath: string; sourcesPath: string; frame: Frame; ledger: Ledger }> {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-daemon-'));
  const framePath = join(dir, 'frame.md');
  writeFrame(framePath, { goal: 'held daemon goal', doneWhen: 'held daemon done', never: ['noise'] });
  const raw = readFileSync(framePath, 'utf8');
  const allDay = updateFrameContent(raw, { windows: [{ id: 'all-day', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }] });
  writeFileSync(framePath, allDay);
  const frame = loadFrame(framePath);
  const ledgerPath = join(dir, 'ledger.jsonl');
  const ledger = new Ledger(ledgerPath);
  const request: AttentionRequest = { id: 'held-daemon-1', source: 'dsh', summary: 'held daemon request', class: 'decide', priority: 2 };
  if (seedHeld) {
    const ingested = await ingestRequest(request, frame, ledger, { modelReady: false });
    assert.equal(ingested.kind, 'held');
  }
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  dsh:\n    enabled: true\n    paths: []\n');
  return { seedHeld, dir, framePath, ledgerPath, sourcesPath, frame, ledger };
}

const judged: JudgeSnapshot = { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, form: 'now', rationale: 'held daemon judge' };
const baseConfig = { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [] };

test('held evaluation obeys daemon judgeLlm/prepareLlm flags and never spends a disabled stage', async () => {
  const s = await setup();
  let judgeCalls = 0;
  const judgeFn = async () => { judgeCalls++; return judged; };
  const daemon = await startAttentionDaemon({
    token: 'held-daemon-token', port: 0, framePath: s.framePath, ledgerPath: s.ledgerPath, sourcesPath: s.sourcesPath,
    heartbeatPath: join(s.dir, 'heartbeat.json'), spoolPath: join(s.dir, 'retry.jsonl'),
    config: { ...baseConfig, judgeLlm: false, prepareLlm: false }, judgeFn,
  });
  try {
    await new Promise(r => setTimeout(r, 350));
    assert.equal(judgeCalls, 0, 'judgeLlm:false must not spend a held judge call');
    assert.equal(s.ledger.all().some(e => e.kind === 'held_eval'), false);
    assert.equal(heldState(s.ledger.all()).items.find(item => item.id === 'held-daemon-1')?.evaluated, false);
  } finally { await daemon.close(); }
});

test('with judgeLlm on and prepareLlm off, held evaluation records a judge once and auto-advances into the surface without spending the disabled Prepare model', async () => {
  const s = await setup();
  let judgeCalls = 0;
  let prepareCalls = 0;
  const judgeFn = async () => { judgeCalls++; return judged; };
  const prepareModel = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {}, doGenerate: async () => { prepareCalls++; throw new Error('prepare model must not be called'); } } as any;
  const daemon = await startAttentionDaemon({
    token: 'held-daemon-token', port: 0, framePath: s.framePath, ledgerPath: s.ledgerPath, sourcesPath: s.sourcesPath,
    heartbeatPath: join(s.dir, 'heartbeat.json'), spoolPath: join(s.dir, 'retry.jsonl'),
    config: { ...baseConfig, judgeLlm: true, prepareLlm: false }, judgeFn, prepareModel,
  });
  try {
    let sawEval = false;
    for (let i = 0; i < 150; i++) {
      if (s.ledger.all().some(e => e.kind === 'held_eval' && e.requestId === 'held-daemon-1')) { sawEval = true; break; }
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(sawEval, true, 'held was evaluated by the enabled Judge stage');
    assert.equal(judgeCalls, 1);
    assert.equal(prepareCalls, 0, 'prepareLlm:false must not spend a held prepare call');
    // Ready held items are advanced automatically (evaluate + release) by the daemon tick.
    let advanced = false;
    for (let i = 0; i < 150; i++) {
      if (!heldState(s.ledger.all()).items.some(x => x.id === 'held-daemon-1')) { advanced = true; break; }
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(advanced, true, 'ready held is auto-released into the normal lifecycle');
    assert.equal(heldState(s.ledger.all()).items.some(x => x.id === 'held-daemon-1'), false);
    assert.ok(s.ledger.all().some(e => e.kind === 'held_release' && e.requestId === 'held-daemon-1'));
    assert.ok(s.ledger.all().some(e => e.kind === 'allocation' && e.allocation.requestIds.includes('held-daemon-1')));
    assert.equal(s.ledger.all().filter(e => e.kind === 'judge').length, 1, 'exactly one judge snapshot is stored');
  } finally { await daemon.close(); }
});

test('judge-upgrade path respects prepareLlm:false when judgeLlm:true', async () => {
  const s = await setup(false);
  let judgeCalls = 0;
  let prepareCalls = 0;
  const judgeFn = async () => { judgeCalls++; return judged; };
  const prepareModel = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {}, doGenerate: async () => { prepareCalls++; throw new Error('prepare model must not be called when prepareLlm is false'); } } as any;
  const daemon = await startAttentionDaemon({
    token: 'held-daemon-token', port: 0, framePath: s.framePath, ledgerPath: s.ledgerPath, sourcesPath: s.sourcesPath,
    heartbeatPath: join(s.dir, 'heartbeat.json'), spoolPath: join(s.dir, 'retry.jsonl'),
    config: { ...baseConfig, judgeLlm: true, prepareLlm: false }, judgeFn, prepareModel,
  });
  try {
    const hookUrl = daemon.handle.url.replace('/hook/claude', '/hook/dsh');
    const res = await fetch(hookUrl, { method: 'POST', headers: { authorization: 'Bearer held-daemon-token', 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'turn_end', session_id: 's-held-upgrade', turn: 1, reason: { kind: 'completed' }, text: 'owner decision ask' }) });
    assert.equal(res.status, 200);
    let sawJudge = false;
    for (let i = 0; i < 150; i++) {
      if (s.ledger.all().some(e => e.kind === 'judge')) { sawJudge = true; break; }
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(sawJudge, true, 'the non-blocking hook was judged');
    await new Promise(r => setTimeout(r, 250));
    assert.equal(judgeCalls, 1);
    assert.equal(prepareCalls, 0, 'prepareLlm:false must not leak a Prepare LLM call on the judge-upgrade path');
  } finally { await daemon.close(); }
});

test('upgradeJudged does not run Prepare when the Frame becomes bootstrap during the judge await', async () => {
  const s = await setup(false);
  let judgeCalls = 0;
  let prepareCalls = 0;
  const judgeFn = async () => { judgeCalls++; writeFileSync(s.framePath, frameTemplate({ bootstrap: true })); return judged; };
  const prepareModel = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {}, doGenerate: async () => { prepareCalls++; throw new Error('doGenerate must not run after frame became bootstrap'); }, doStream: async () => { prepareCalls++; throw new Error('doStream must not run after frame became bootstrap'); } } as any;
  const daemon = await startAttentionDaemon({
    token: 'held-daemon-token', port: 0, framePath: s.framePath, ledgerPath: s.ledgerPath, sourcesPath: s.sourcesPath,
    heartbeatPath: join(s.dir, 'heartbeat.json'), spoolPath: join(s.dir, 'retry.jsonl'),
    config: { ...baseConfig, judgeLlm: true, prepareLlm: true }, judgeFn, prepareModel, prepareModelId: 'fake-prepare',
  });
  try {
    const hookUrl = daemon.handle.url.replace('/hook/claude', '/hook/dsh');
    const res = await fetch(hookUrl, { method: 'POST', headers: { authorization: 'Bearer held-daemon-token', 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'turn_end', session_id: 's-frame-flip', turn: 1, reason: { kind: 'completed' }, text: 'owner decision ask' }) });
    assert.equal(res.status, 200);
    let sawJudge = false;
    for (let i = 0; i < 150; i++) {
      if (judgeCalls > 0) { sawJudge = true; break; }
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(sawJudge, true);
    await new Promise(r => setTimeout(r, 250));
    assert.equal(prepareCalls, 0, 'no Prepare model work after the Frame became undefined during judge await');
  } finally { await daemon.close(); }
});

test('daemon heartbeat is fresh while a long held model batch is still running', async () => {
  const s = await setup(true);
  const judgeFn = async () => { await new Promise(r => setTimeout(r, 400)); return judged; };
  const daemon = await startAttentionDaemon({
    token: 'held-daemon-token', port: 0, framePath: s.framePath, ledgerPath: s.ledgerPath, sourcesPath: s.sourcesPath,
    heartbeatPath: join(s.dir, 'heartbeat.json'), spoolPath: join(s.dir, 'retry.jsonl'),
    config: { ...baseConfig, judgeLlm: true, prepareLlm: false }, judgeFn,
  });
  try {
    const hb = JSON.parse(readFileSync(join(s.dir, 'heartbeat.json'), 'utf8')) as any;
    assert.equal(typeof hb.lastTickAt, 'string', 'tick start refreshes the heartbeat before the slow judge finishes');
    assert.ok(Date.now() - Date.parse(hb.lastTickAt) < 2000, 'heartbeat is fresh while the model batch is running');
  } finally { await daemon.close(); }
});

test('daemon held tick re-reads the live Frame after a mid-tick change and never releases or adopts a stale contract', async () => {
  const s = await setup(false);
  const preReq: AttentionRequest = { id: 'daemon-pre-evaluated', source: 'dsh', summary: 'pre-evaluated held', class: 'decide', priority: 2 };
  s.ledger.appendAll([
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: preReq },
    { kind: 'held', at: '2026-12-10T00:00:01.000Z', requestId: preReq.id, reason: 'model_unavailable' },
  ]);
  const evaluated = await evaluateHeldRequests({ ledger: s.ledger, frame: s.frame, readyNow: () => true, judgeFn: async () => judged, now: new Date('2026-12-16T10:00:00.000Z') });
  assert.equal(evaluated.evaluated, 1);
  const pendingReq: AttentionRequest = { id: 'daemon-pending-race', source: 'dsh', summary: 'pending held race', class: 'decide', priority: 2 };
  s.ledger.appendAll([
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: pendingReq },
    { kind: 'held', at: '2026-12-10T00:00:01.000Z', requestId: pendingReq.id, reason: 'model_unavailable' },
  ]);
  const oldRef = frameReference(s.frame);
  const preJudge = s.ledger.all().find((e): e is any => e.kind === 'judge' && e.requestId === preReq.id);
  assert.deepEqual(preJudge.frameRef, oldRef);
  let judgeCalls = 0;
  const judgeFn = async () => {
    judgeCalls++;
    writeFileSync(s.framePath, updateFrameContent(readFileSync(s.framePath, 'utf8'), { never: ['noise', 'daemon-tick-change'] }), 'utf8');
    return judged;
  };
  const daemon = await startAttentionDaemon({
    token: 'held-daemon-token', port: 0, framePath: s.framePath, ledgerPath: s.ledgerPath, sourcesPath: s.sourcesPath,
    heartbeatPath: join(s.dir, 'heartbeat.json'), spoolPath: join(s.dir, 'retry.jsonl'),
    config: { ...baseConfig, judgeLlm: true, prepareLlm: false }, judgeFn,
  });
  try {
    for (let i = 0; i < 150 && judgeCalls === 0; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(judgeCalls, 1, 'the pending held item was judged once before the Frame changed');
    await new Promise(r => setTimeout(r, 350));
    const events = s.ledger.all();
    const newRef = frameReference(loadFrame(s.framePath));
    assert.notDeepEqual(newRef, oldRef, 'the judge callback changed the active Frame');
    assert.equal(events.some(e => e.kind === 'judge' && e.requestId === pendingReq.id), false, 'the pending item did not commit its stale judgment');
    assert.equal(events.some(e => e.kind === 'held_eval' && e.requestId === pendingReq.id), false, 'no stale held preview was stored');
    assert.equal(events.some(e => e.kind === 'held_release' && e.requestId === preReq.id), false, 'the previously evaluated item was not auto-released after the Frame changed');
    assert.equal(events.some(e => e.kind === 'allocation' && e.allocation.requestIds.includes(preReq.id)), false);
    const held = heldState(events);
    assert.equal(held.items.find(i => i.id === preReq.id)?.evaluated, true, 'the old preview remains held and visible');
    assert.equal(held.items.find(i => i.id === pendingReq.id)?.evaluated, false, 'the interrupted evaluation is retryable');
  } finally {
    await daemon.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('daemon Judge events keep the FrameRef of the verdict even when the Frame changes before commit', async () => {
  const s = await setup(false);
  const oldRef = frameReference(loadFrame(s.framePath));
  let judgeCalls = 0;
  const judgeFn = async () => {
    judgeCalls++;
    writeFileSync(s.framePath, updateFrameContent(readFileSync(s.framePath, 'utf8'), { never: ['noise', 'changed-after-verdict'] }), 'utf8');
    return judged;
  };
  const daemon = await startAttentionDaemon({
    token: 'held-daemon-token', port: 0, framePath: s.framePath, ledgerPath: s.ledgerPath, sourcesPath: s.sourcesPath,
    heartbeatPath: join(s.dir, 'heartbeat.json'), spoolPath: join(s.dir, 'retry.jsonl'),
    config: { ...baseConfig, judgeLlm: true, prepareLlm: false }, judgeFn,
  });
  try {
    const hookUrl = daemon.handle.url.replace('/hook/claude', '/hook/dsh');
    const res = await fetch(hookUrl, { method: 'POST', headers: { authorization: 'Bearer held-daemon-token', 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'turn_end', session_id: 's-frame-ref', turn: 1, reason: { kind: 'completed' }, text: 'owner decision ask' }) });
    assert.equal(res.status, 200);
    let judgeEvent: any;
    for (let i = 0; i < 150 && !judgeEvent; i++) {
      judgeEvent = s.ledger.all().find((e): e is any => e.kind === 'judge');
      if (!judgeEvent) await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(judgeEvent, 'the daemon wrote its Judge event');
    assert.equal(judgeCalls >= 1, true);
    const currentRef = frameReference(loadFrame(s.framePath));
    assert.notDeepEqual(currentRef, oldRef);
    assert.deepEqual(judgeEvent.frameRef, oldRef, 'the Judge event keeps the Frame that produced the verdict, not the later commit-time Frame');
    assert.notDeepEqual(judgeEvent.frameRef, currentRef);
  } finally {
    await daemon.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('prejudge preset keeps its own FrameRef when the Frame changes during pre-ingest Judge', async () => {
  const s = await setup(false);
  const oldRef = frameReference(loadFrame(s.framePath));
  const oldAt = new Date(Date.now() - 4 * 86_400_000).toISOString();
  const request: any = { id: 'old-paused-sentinel-source', source: 'test', summary: 'old debt', class: 'signal', priority: 1, receivedAt: oldAt };
  const alloc: any = { requestIds: [request.id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', priority: 1, visibility: 'listed', mergedFrom: [], priorRefs: [], reason: 'quiet hours', decidedAt: oldAt };
  const d = attachDistinction(request, s.frame, alloc);
  s.ledger.appendAll([
    { kind: 'request_received', at: oldAt, request },
    { kind: 'allocation', at: oldAt, allocation: alloc },
    { kind: 'distinction', at: d.at, distinction: d },
  ]);
  let judgeCalls = 0;
  const judgeFn = async () => {
    judgeCalls++;
    writeFileSync(s.framePath, updateFrameContent(readFileSync(s.framePath, 'utf8'), { never: ['noise', 'changed-during-prejudge'] }), 'utf8');
    return judged;
  };
  const daemon = await startAttentionDaemon({
    token: 'held-daemon-token', port: 0, framePath: s.framePath, ledgerPath: s.ledgerPath, sourcesPath: s.sourcesPath,
    heartbeatPath: join(s.dir, 'heartbeat.json'), spoolPath: join(s.dir, 'retry.jsonl'),
    config: { ...baseConfig, judgeLlm: true, prepareLlm: false }, judgeFn,
  });
  try {
    let judgeEvent: any;
    for (let i = 0; i < 200 && !judgeEvent; i++) {
      judgeEvent = s.ledger.all().find((e): e is any => e.kind === 'judge' && String(e.requestId).startsWith('sentinel:debt:'));
      if (!judgeEvent) await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(judgeEvent, 'the sentinel prejudge wrote a Judge event');
    assert.equal(judgeCalls, 1);
    const currentRef = frameReference(loadFrame(s.framePath));
    assert.notDeepEqual(currentRef, oldRef);
    assert.deepEqual(judgeEvent.frameRef, oldRef, 'the preset verdict keeps the FrameRef from prejudge, not the commit-time Frame');
    assert.notDeepEqual(judgeEvent.frameRef, currentRef);
  } finally {
    await daemon.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});
