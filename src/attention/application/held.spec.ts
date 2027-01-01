import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { ingestRequest } from './ingest.js';
import { writeFrame } from './bootstrap.js';
import { frameReference, loadFrame, parseFrameContent, updateFrameContent } from './frame.js';
import { heldFrameCheck, heldState } from './held.js';
import { advanceHeldRequests, evaluateHeldRequests, releaseHeldRequests } from './held-runtime.js';
import { confirmHeldArchive, planHeldArchive } from './archive.js';
import { surfacePayload, statusPayload } from '../transport/ui-read-model.js';
import { ATTN_UNAVAILABLE_REASON } from '../core/model-readiness.js';
import type { AttentionRequest, Frame, JudgeSnapshot } from '../core/types.js';

function allDayFrame(dir: string): Frame {
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: ['noise'] });
  const updated = updateFrameContent(readFileSync(fp, 'utf8'), { windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }] });
  writeFileSync(fp, updated, 'utf8');
  return loadFrame(fp);
}

function mockConfig(dir: string): string {
  const cfg = join(dir, 'mock.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'mock', name: 'mock-model' } }));
  return cfg;
}

const judgeSnapshot: JudgeSnapshot = { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: .6, monitor: .3, option: .2, risk: .3 }, form: 'now', rationale: 'needs a decision' };

test('unready source events become held without allocations; legacy unavailable allocations are also held, not focus', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-ingest-'));
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = mockConfig(dir);
  try {
    const frame = allDayFrame(dir);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    const req: AttentionRequest = { id: 'h1', source: 'dsh', summary: '普通状态', class: 'outcome', priority: 1, kind: 'status' };
    const result = await ingestRequest(req, frame, ledger);
    assert.equal(result.kind, 'held');
    assert.equal(ledger.all().filter(e => e.kind === 'allocation').length, 0);
    assert.ok(ledger.all().some(e => e.kind === 'held' && e.requestId === 'h1' && e.reason === 'model_unavailable'));
    assert.equal(surfacePayload(ledger, frame).groups.find((g: any) => g.id === 'focus')!.items.some((i: any) => i.id === 'h1'), false);
    let state = heldState(ledger.all());
    assert.equal(state.items.some(item => item.id === 'h1' && !item.legacy && !item.evaluated), true);
    // A legacy deterministic accept/now row written by an older version is shown as held too.
    ledger.appendAll([
      { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: { id: 'legacy1', source: 'dsh', summary: '旧记录', class: 'outcome', priority: 1 } },
      { kind: 'allocation', at: '2026-12-10T00:00:00.000Z', allocation: { requestIds: ['legacy1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: ATTN_UNAVAILABLE_REASON, decidedAt: '2026-12-10T00:00:00.000Z' } },
    ]);
    state = heldState(ledger.all());
    assert.equal(state.legacy >= 1, true);
    assert.equal(state.ids.has('legacy1'), true);
    assert.equal(surfacePayload(ledger, frame).groups.find((g: any) => g.id === 'focus')!.items.some((i: any) => i.id === 'legacy1'), false);
  } finally {
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('held is evaluated by A_attn first; release applies the stored Judge without a new model call and moves it into attention', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-eval-'));
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = mockConfig(dir);
  try {
    const frame = allDayFrame(dir);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    const req: AttentionRequest = { id: 'h2', source: 'dsh', summary: '需要你决定', class: 'outcome', priority: 1, kind: 'status' };
    assert.equal((await ingestRequest(req, frame, ledger)).kind, 'held');
    let judgeCalls = 0;
    const now = new Date();
    const evaluated = await evaluateHeldRequests({ ledger, frame, now, readyNow: () => true, judgeFn: async () => { judgeCalls++; return judgeSnapshot; } });
    assert.equal(evaluated.evaluated, 1);
    assert.equal(judgeCalls, 1);
    let state = heldState(ledger.all());
    assert.equal(state.evaluated, 1);
    assert.equal(state.items.find(item => item.id === 'h2')?.evaluated, true);
    assert.equal(surfacePayload(ledger, frame, now).groups.find((g: any) => g.id === 'focus')!.items.some((i: any) => i.id === 'h2'), false, 'evaluated held is still not surfaced');
    assert.ok(ledger.all().some(e => e.kind === 'held_eval' && e.requestId === 'h2'));
    const released = releaseHeldRequests({ ledger, frame, now });
    assert.equal(released.released, 1);
    assert.equal(judgeCalls, 1, 'release uses the stored Judge, no second model call');
    state = heldState(ledger.all());
    assert.equal(state.items.length, 0);
    assert.ok(ledger.all().some(e => e.kind === 'allocation' && e.allocation.requestIds.includes('h2')));
    assert.ok(ledger.all().some(e => e.kind === 'held_release' && e.requestId === 'h2'));
    const focus = surfacePayload(ledger, frame, now).groups.find((g: any) => g.id === 'focus')!;
    assert.equal(focus.items.some((i: any) => i.id === 'h2'), true, 'released item enters focus under the all-day window');
  } finally {
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('held archive and status summary: archived held items stay out of attention; unready status reports held count', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-archive-'));
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = mockConfig(dir);
  try {
    const frame = allDayFrame(dir);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    const req: AttentionRequest = { id: 'h3', source: 'dsh', summary: '普通状态', class: 'outcome', priority: 1, kind: 'status' };
    await ingestRequest(req, frame, ledger);
    const status: any = statusPayload(ledger, join(dir, 'frame.md'));
    assert.equal(status.held.count, 1);
    assert.equal(status.held.newHeld, 1);
    assert.equal(status.held.pendingEvaluation, 1);
    assert.equal(status.surface.groups.find((g: any) => g.id === 'focus')!.items.some((i: any) => i.id === 'h3'), false);
    assert.deepEqual(status.counts.dueNow, 0);
    const plan = planHeldArchive({ ledger });
    assert.equal(plan.totalCount, 1);
    const archived = confirmHeldArchive({ ledger, selectionHash: plan.selectionHash });
    assert.equal(archived.ok, true);
    if (archived.ok) assert.equal(archived.count, 1);
    const afterArchive = heldState(ledger.all());
    assert.equal(afterArchive.items.length, 0);
    assert.equal(afterArchive.archivedIds.has('h3'), true, 'archived id is retained for surface exclusion');
    const afterSurface = surfacePayload(ledger, frame);
    assert.equal(afterSurface.groups.some((g: any) => g.items.some((i: any) => i.id === 'h3')), false, 'archived held item never reappears as needs-repair or another surface bucket');
  } finally {
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a held id is not auto-allocated on redelivery after Hozo becomes ready; only explicit release moves it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-redelivery-'));
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = mockConfig(dir);
  try {
    const frame = allDayFrame(dir);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    const req: AttentionRequest = { id: 'h-redeliver', source: 'dsh', summary: '需要决定', class: 'decide', priority: 2 };
    assert.equal((await ingestRequest(req, frame, ledger, { modelReady: false })).kind, 'held');
    assert.equal((await ingestRequest(req, frame, ledger, { modelReady: true })).kind, 'held', 'redelivery stays held');
    assert.equal(ledger.all().filter(e => e.kind === 'allocation').length, 0, 'redelivery must not create attention');
    assert.equal((await ingestRequest(req, frame, ledger, { modelReady: false })).kind, 'held');
    assert.equal(ledger.all().filter(e => e.kind === 'request_received').length, 1, 'still idempotent');
    await evaluateHeldRequests({ ledger, frame, readyNow: () => true, judgeFn: async () => judgeSnapshot });
    assert.equal(heldState(ledger.all()).items.find(item => item.id === 'h-redeliver')?.evaluated, true);
    assert.equal(surfacePayload(ledger, frame).groups.find((g: any) => g.id === 'focus')!.items.length, 0, 'evaluated but not released stays out of attention');
    assert.equal(releaseHeldRequests({ ledger, frame }).released, 1);
    assert.equal(ledger.all().some(e => e.kind === 'allocation' && e.allocation.requestIds.includes('h-redeliver')), true);
  } finally {
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('held evaluation through the production judge model path records a judge snapshot that release can reuse', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-judge-model-'));
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = mockConfig(dir);
  try {
    const frame = allDayFrame(dir);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    const req: AttentionRequest = { id: 'h-model', source: 'dsh', summary: '需要模型判断', class: 'decide', priority: 2 };
    assert.equal((await ingestRequest(req, frame, ledger)).kind, 'held');
    const payload = { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, form: 'now', rationale: 'model judged', intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['x'], impacts: ['y'], missing: [] }, rationale: 'ok' } };
    const model = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-judge', supportedUrls: {}, doGenerate: async () => ({ content: [{ type: 'text', text: JSON.stringify(payload) }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 4, totalTokens: 9 }, warnings: [] }) } as any;
    const evaluated = await evaluateHeldRequests({ ledger, frame, readyNow: () => true, judgeModel: model, judgeModelId: 'fake-judge' });
    assert.equal(evaluated.evaluated, 1, 'the production model path evaluated the held item');
    assert.equal(evaluated.errors, 0);
    assert.ok(ledger.all().some(e => e.kind === 'judge' && e.requestId === req.id), 'judgeRequest writes spans only; the held evaluator must persist the snapshot');
    const released = releaseHeldRequests({ ledger, frame });
    assert.equal(released.released, 1, 'release reuses the persisted snapshot from the model path');
    assert.equal(released.skipped, 0);
    assert.ok(ledger.all().some(e => e.kind === 'allocation' && e.allocation.requestIds.includes(req.id)));
  } finally {
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy unavailable allocations are read-only: evaluation, release and archive never rewrite them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-legacy-readonly-'));
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = mockConfig(dir);
  try {
    const frame = allDayFrame(dir);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    ledger.appendAll([
      { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: { id: 'legacy-ro', source: 'dsh', summary: '旧记录', class: 'outcome', priority: 1 } },
      { kind: 'allocation', at: '2026-12-10T00:00:00.000Z', allocation: { requestIds: ['legacy-ro'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: ATTN_UNAVAILABLE_REASON, decidedAt: '2026-12-10T00:00:00.000Z' } },
    ]);
    const before = ledger.all();
    let state = heldState(before);
    assert.equal(state.items.find(item => item.id === 'legacy-ro')?.legacy, true);
    assert.equal(state.items.find(item => item.id === 'legacy-ro')?.evaluated, false);
    assert.equal(state.legacy, 1);
    assert.equal(state.evaluated, 0);
    assert.equal(state.pendingEvaluation, 0, 'legacy rows are not pending evaluation');
    const evaluated = await evaluateHeldRequests({ ledger, frame, readyNow: () => true, judgeFn: async () => judgeSnapshot });
    assert.equal(evaluated.evaluated, 0);
    assert.equal(evaluated.remaining, 0);
    assert.equal(releaseHeldRequests({ ledger, frame, requestIds: ['legacy-ro'] }).released, 0);
    assert.equal(planHeldArchive({ ledger, requestIds: ['legacy-ro'] }).totalCount, 0);
    assert.equal(ledger.all().length, before.length, 'no held_eval/allocation/release/archive event is appended to legacy records');
    assert.equal(ledger.all().some(e => ['held_eval', 'held_release', 'held_archive', 'archive'].includes(e.kind)), false);
    assert.equal(ledger.all().filter(e => e.kind === 'allocation').length, 1, 'the original allocation is unchanged');
    state = heldState(ledger.all());
    assert.equal(state.items.find(item => item.id === 'legacy-ro')?.legacy, true);
    assert.equal(surfacePayload(ledger, frame).groups.some((g: any) => g.items.some((i: any) => i.id === 'legacy-ro')), false, 'legacy remains out of every surface bucket');
  } finally {
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('terminal legacy unavailable records stay out of the surface as well as non-terminal legacy rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-legacy-terminal-'));
  try {
  const frame = allDayFrame(dir);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  ledger.appendAll([
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: { id: 'legacy-terminal', source: 'dsh', summary: '旧已处理记录', class: 'outcome', priority: 1 } },
    { kind: 'allocation', at: '2026-12-10T00:00:00.000Z', allocation: { requestIds: ['legacy-terminal'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: ATTN_UNAVAILABLE_REASON, decidedAt: '2026-12-10T00:00:00.000Z' } },
    { kind: 'delivery', at: '2026-12-10T00:01:00.000Z', requestId: 'legacy-terminal', form: 'now' },
  ]);
  const state = heldState(ledger.all());
  assert.equal(state.items.some(item => item.id === 'legacy-terminal'), false, 'terminal legacy rows are not counted as active held');
  assert.equal(state.ids.has('legacy-terminal'), true, 'terminal legacy ids stay excluded from every surface bucket');
  assert.equal(surfacePayload(ledger, frame).groups.some((g: any) => g.items.some((i: any) => i.id === 'legacy-terminal')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('held evaluation stops with no judge or held_eval event when readiness vanishes during the judge await', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-readiness-race-'));
  const config = join(dir, 'mock.config.json');
  writeFileSync(config, JSON.stringify({ model: { provider: 'mock', name: 'mock-model' } }));
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = config;
  try {
    const frame = allDayFrame(dir);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    const req: AttentionRequest = { id: 'h-ready-race', source: 'dsh', summary: 'race', class: 'decide', priority: 2 };
    assert.equal((await ingestRequest(req, frame, ledger, { modelReady: false })).kind, 'held');
    let checks = 0;
    let judgeCalls = 0;
    const res = await evaluateHeldRequests({ ledger, frame, readyNow: () => { checks++; return checks <= 2; }, judgeFn: async () => { judgeCalls++; return judgeSnapshot; } });
    assert.equal(judgeCalls, 1, 'the first readiness check allowed the judge call');
    assert.equal(res.evaluated, 0);
    assert.equal(ledger.all().some(e => e.kind === 'judge'), false, 'no judge snapshot is committed after readiness vanishes');
    assert.equal(ledger.all().some(e => e.kind === 'held_eval'), false, 'no held evaluation is committed after readiness vanishes');
    assert.equal(heldState(ledger.all()).pendingEvaluation, 1);
  } finally {
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ready models auto-advance held and legacy unavailable items into the normal lifecycle (append-only)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-advance-'));
  try {
  const frame = allDayFrame(dir);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const oldAlloc = { requestIds: ['legacy-held'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: ATTN_UNAVAILABLE_REASON, decidedAt: '2026-12-10T00:00:00.000Z' } as const;
  ledger.appendAll([
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: { id: 'new-held', source: 'dsh', summary: '新暂存', class: 'decide', priority: 2 } },
    { kind: 'held', at: '2026-12-10T00:00:01.000Z', requestId: 'new-held', reason: 'model_unavailable' },
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: { id: 'legacy-held', source: 'dsh', summary: '旧暂存', class: 'decide', priority: 2 } },
    { kind: 'allocation', at: '2026-12-10T00:00:00.000Z', allocation: oldAlloc as any },
  ]);
  const beforeLen = ledger.all().length;
  const notReady = await advanceHeldRequests({ ledger, frame, readyNow: () => false, judgeFn: async () => judgeSnapshot });
  assert.equal(notReady.remaining, 2);
  assert.equal(ledger.all().length, beforeLen, 'not-ready advance writes nothing');
  const res = await advanceHeldRequests({ ledger, frame, readyNow: () => true, judgeFn: async () => judgeSnapshot, limit: 4, now: new Date('2026-12-16T10:00:00.000Z') });
  assert.equal(res.released, 1, 'new held is evaluated and released without a user release action');
  assert.equal(res.adoptedLegacy, 1, 'legacy unavailable allocation is adopted');
  assert.equal(res.remaining, 0);
  const events = ledger.all();
  assert.ok(events.some(e => e.kind === 'held_eval' && e.requestId === 'new-held' && e.allocation));
  assert.ok(events.some(e => e.kind === 'held_release' && e.requestId === 'new-held'));
  assert.ok(events.some(e => e.kind === 'held_transition' && e.requestId === 'legacy-held' && e.from === 'legacy_unavailable' && e.outcome === 'admitted' && e.by === 'a_hozo'));
  const legacyAllocs = events.filter((e): e is any => e.kind === 'allocation' && e.allocation.requestIds.includes('legacy-held'));
  assert.equal(legacyAllocs.length, 2);
  assert.equal(legacyAllocs[0].allocation.reason, ATTN_UNAVAILABLE_REASON, 'legacy allocation event is preserved unchanged');
  assert.equal(legacyAllocs[1].allocation.revision, 2);
  assert.notEqual(legacyAllocs[1].allocation.reason, ATTN_UNAVAILABLE_REASON);
  const hs = heldState(events);
  assert.equal(hs.newHeld, 0);
  assert.equal(hs.legacy, 0);
  const surface: any = surfacePayload(ledger, frame, new Date(2026, 11, 16, 10, 0));
  const ids = surface.groups.flatMap((g: any) => g.items.map((i: any) => i.id));
  assert.ok(ids.includes('new-held'), 'new held advanced into normal surface');
  assert.ok(ids.includes('legacy-held'), 'legacy held advanced into normal surface');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ready held evaluation/adoption failure writes a needs_repair transition and surfaces a visible anomaly record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-repair-'));
  try {
  const frame = allDayFrame(dir);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const oldAlloc = { requestIds: ['legacy-held'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: ATTN_UNAVAILABLE_REASON, decidedAt: '2026-12-10T00:00:00.000Z' } as const;
  ledger.appendAll([
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: { id: 'new-held', source: 'dsh', summary: 'new held repair', class: 'decide', priority: 2 } },
    { kind: 'held', at: '2026-12-10T00:00:01.000Z', requestId: 'new-held', reason: 'model_unavailable' },
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: { id: 'legacy-held', source: 'dsh', summary: 'legacy held repair', class: 'decide', priority: 2 } },
    { kind: 'allocation', at: '2026-12-10T00:00:00.000Z', allocation: oldAlloc as any },
  ]);
  const res = await advanceHeldRequests({ ledger, frame, readyNow: () => true, judgeFn: async () => { throw new Error('judge network down'); }, limit: 4, now: new Date('2026-12-16T10:00:00.000Z') });
  assert.ok(res.errors >= 2, 'both failures are counted');
  const events = ledger.all();
  const transitions = events.filter((e): e is any => e.kind === 'held_transition' && e.outcome === 'needs_repair');
  assert.equal(transitions.length, 2);
  assert.ok(transitions.some(e => e.requestId === 'new-held' && e.from === 'held' && e.by === 'a_hozo' && /judge network down/.test(String(e.reason))));
  assert.ok(transitions.some(e => e.requestId === 'legacy-held' && e.from === 'legacy_unavailable' && e.by === 'a_hozo' && /judge network down/.test(String(e.reason))));
  const hs = heldState(events);
  assert.equal(hs.newHeld + hs.legacy, 0, 'failed items are no longer silently held');
  assert.equal(hs.ids.has('new-held'), false);
  assert.equal(hs.ids.has('legacy-held'), false);
  const surface: any = surfacePayload(ledger, frame, new Date(2026, 11, 16, 10, 0));
  const items = surface.groups.flatMap((g: any) => g.items);
  const newItem = items.find((i: any) => i.id === 'new-held');
  const legacyItem = items.find((i: any) => i.id === 'legacy-held');
  assert.ok(newItem, 'failed new held is visible');
  assert.ok(legacyItem, 'failed legacy held is visible');
  assert.equal(newItem.bucket, 'needsRepair');
  assert.equal(newItem.repairReason, 'held-needs-repair');
  assert.equal(legacyItem.bucket, 'needsRepair');
  assert.equal(legacyItem.repairReason, 'held-needs-repair');
  assert.equal(events.filter(e => e.kind === 'allocation' && e.allocation.requestIds.includes('legacy-held')).length, 1, 'old legacy allocation is preserved unchanged');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy held adoption defers judge memory exposure until the adoption commits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-adopt-exposure-'));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_CONFIG = mockConfig(dir);
  process.env.HOZO_ATTENTION_DIR = join(dir, 'attn');
  try {
    const frame = allDayFrame(dir);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    mkdirSync(join(dir, 'memory'), { recursive: true });
    writeFileSync(join(dir, 'memory', 'MEMORY.md'), '- [probe](probe.md) — probe memory for exposure test\n', 'utf8');
    ledger.appendAll([
      { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: { id: 'legacy-exp', source: 'dsh', summary: 'legacy exposure probe', class: 'decide', priority: 2 } },
      { kind: 'allocation', at: '2026-12-10T00:00:00.000Z', allocation: { requestIds: ['legacy-exp'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: ATTN_UNAVAILABLE_REASON, decidedAt: '2026-12-10T00:00:00.000Z' } as any },
    ]);
    const payload = { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, form: 'now', rationale: 'legacy adoption', intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'ok' }, urgency: { immediate: false, evidence: [] } };
    let modelCalls = 0;
    const model = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-judge', supportedUrls: {}, doGenerate: async () => { modelCalls++; return { content: [{ type: 'text', text: JSON.stringify(payload) }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 4, totalTokens: 9 }, warnings: [] }; } } as any;
    const before = ledger.all().length;
    // Readiness is true for the initial check + loop check, then vanishes right after the judge await.
    let checks = 0;
    const raced = await advanceHeldRequests({ ledger, frame, readyNow: () => { checks++; return checks <= 4; }, judgeModel: model, judgeModelId: 'fake-judge', limit: 4 });
    assert.equal(modelCalls, 1, 'the real judge model ran');
    assert.equal(raced.adoptedLegacy, 0);
    assert.equal(raced.remaining, 1);
    assert.equal(ledger.all().length, before, 'no judge/memory_exposure/held_transition is committed when readiness vanishes after the judge');
    assert.equal(ledger.all().some(e => e.kind === 'memory_exposure' && e.requestId === 'legacy-exp'), false, 'deferred exposure is not leaked');
    assert.equal(heldState(ledger.all()).legacy, 1);
    const adopted = await advanceHeldRequests({ ledger, frame, readyNow: () => true, judgeModel: model, judgeModelId: 'fake-judge', limit: 4 });
    assert.equal(adopted.adoptedLegacy, 1);
    const events = ledger.all();
    const expIndex = events.findIndex((e): e is any => e.kind === 'memory_exposure' && e.requestId === 'legacy-exp' && e.stage === 'judge');
    assert.ok(expIndex >= 0, 'successful adoption commits the deferred judge exposure');
    assert.ok((events[expIndex] as any).memoryIds.includes('file-memory:index'));
    const judgeIndex = events.findIndex((e): e is any => e.kind === 'judge' && e.requestId === 'legacy-exp');
    assert.ok(judgeIndex > expIndex && judgeIndex === expIndex + 1, 'exposure is committed atomically with the judge snapshot');
    assert.equal(heldState(events).legacy, 0);
  } finally {
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});


test('legacy held adoption runs the configured Prepare model and commits its deferred exposure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-adopt-prepare-'));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_CONFIG = mockConfig(dir);
  process.env.HOZO_ATTENTION_DIR = join(dir, 'attn');
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    const frame = allDayFrame(dir);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    mkdirSync(join(dir, 'memory'), { recursive: true });
    writeFileSync(join(dir, 'memory', 'MEMORY.md'), '- [probe](probe.md) — probe memory for prepare exposure\n', 'utf8');
    ledger.appendAll([
      { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: { id: 'legacy-prep', source: 'dsh', summary: 'legacy prepare probe', class: 'decide', priority: 2 } },
      { kind: 'allocation', at: '2026-12-10T00:00:00.000Z', allocation: { requestIds: ['legacy-prep'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: ATTN_UNAVAILABLE_REASON, decidedAt: '2026-12-10T00:00:00.000Z' } as any },
    ]);
    let prepareCalls = 0;
    const prepareModel = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {}, doGenerate: async () => { prepareCalls++; return { content: [{ type: 'text', text: '【结论】LLM prepared legacy' }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, warnings: [] }; }, doStream: async () => { throw new Error('unexpected stream in direct runtime=0 path'); } } as any;
    const res = await advanceHeldRequests({ ledger, frame, readyNow: () => true, judgeFn: async () => judgeSnapshot, prepareModel, prepareModelId: 'fake-prepare', limit: 4 });
    assert.equal(res.adoptedLegacy, 1);
    assert.equal(prepareCalls, 1, 'legacy adoption calls the configured Prepare model');
    const events = ledger.all();
    const prepared = events.find((e): e is any => e.kind === 'prepared' && e.requestId === 'legacy-prep');
    assert.ok(prepared, 'prepared event exists for the adopted legacy row');
    assert.equal(prepared.prepared.engine, 'llm', 'legacy adoption does not silently skip the Prepare model');
    assert.match(prepared.prepared.content, /LLM prepared legacy/);
    const prepareExp = events.findIndex((e): e is any => e.kind === 'memory_exposure' && e.requestId === 'legacy-prep' && e.stage === 'prepare');
    assert.ok(prepareExp >= 0, 'deferred Prepare exposure is committed with the adoption batch');
    assert.ok((events[prepareExp] as any).memoryIds.includes('file-memory:index'));
    const judgeIdx = events.findIndex((e): e is any => e.kind === 'judge' && e.requestId === 'legacy-prep');
    assert.ok(judgeIdx > prepareExp, 'prepare exposure is inside the same commit batch after the judge snapshot');
    assert.equal(heldState(events).legacy, 0);
  } finally {
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('held auto-advance rechecks readiness before releasing previously evaluated items', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-release-ready-'));
  try {
  const frame = allDayFrame(dir);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  ledger.appendAll([
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: { id: 'held-a', source: 'dsh', summary: 'A', class: 'decide', priority: 2 } },
    { kind: 'held', at: '2026-12-10T00:00:01.000Z', requestId: 'held-a', reason: 'model_unavailable' },
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: { id: 'held-b', source: 'dsh', summary: 'B', class: 'decide', priority: 2 } },
    { kind: 'held', at: '2026-12-10T00:00:01.000Z', requestId: 'held-b', reason: 'model_unavailable' },
  ]);
  const first = await evaluateHeldRequests({ ledger, frame, readyNow: () => true, judgeFn: async () => judgeSnapshot, limit: 1 });
  assert.equal(first.evaluated, 1, 'held-a is evaluated and remains held until a release tick');
  assert.equal(heldState(ledger.all()).items.find(i => i.id === 'held-a')?.evaluated, true);
  let checks = 0;
  const raced = await advanceHeldRequests({ ledger, frame, readyNow: () => { checks++; return checks <= 2; }, judgeFn: async () => judgeSnapshot, limit: 4, now: new Date('2026-12-16T10:00:00.000Z') });
  assert.equal(raced.released, 0, 'no release when readiness vanished during the tick');
  const events = ledger.all();
  assert.equal(events.some(e => e.kind === 'held_release' && e.requestId === 'held-a'), false);
  assert.equal(events.filter(e => e.kind === 'allocation' && e.allocation.requestIds.includes('held-a')).length, 0);
  assert.equal(heldState(events).items.find(i => i.id === 'held-a')?.evaluated, true, 'evaluated preview stays held');
  const ready = await advanceHeldRequests({ ledger, frame, readyNow: () => true, judgeFn: async () => judgeSnapshot, limit: 4, now: new Date('2026-12-16T10:00:00.000Z') });
  assert.equal(ready.released, 2, 'both evaluated items are released on the next ready tick');
  assert.equal(heldState(ledger.all()).newHeld, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('held evaluation and release preserve complete evidenceText from the stored request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-evidence-'));
  try {
  const frame = allDayFrame(dir);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const evidenceText = 'held full evidence ' + 'H'.repeat(500) + ' HELD_EVIDENCE_TAIL';
  const req: AttentionRequest = {
    id: 'held-evidence', source: 'dsh', summary: evidenceText.slice(0, 400), evidenceText,
    class: 'decide', priority: 2,
  };
  ledger.appendAll([
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: req },
    { kind: 'held', at: '2026-12-10T00:00:01.000Z', requestId: req.id, reason: 'model_unavailable' },
  ]);
  let seen = '';
  const evaluated = await evaluateHeldRequests({ ledger, frame, readyNow: () => true, judgeFn: async (request) => { seen = request.evidenceText ?? ''; return judgeSnapshot; } });
  assert.equal(evaluated.evaluated, 1);
  assert.equal(seen, evidenceText, 'held evaluation judges from the complete stored evidence');
  assert.equal(heldState(ledger.all()).items.find(i => i.id === req.id)?.request?.evidenceText, evidenceText, 'the evaluated held item keeps full evidence while held');
  const released = releaseHeldRequests({ ledger, frame, now: new Date('2026-12-16T10:00:00.000Z') });
  assert.equal(released.released, 1);
  const snapshots = ledger.all().filter((e): e is Extract<typeof e, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === req.id);
  assert.equal(snapshots[snapshots.length - 1].request.evidenceText, evidenceText, 'the stored request keeps full evidence through release');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('held release fails closed after a Frame change, stays held without re-judging, and recovers when the original Frame returns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-frameref-'));
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = mockConfig(dir);
  try {
    const fp = join(dir, 'frame.md');
    const frame = allDayFrame(dir);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    const req: AttentionRequest = { id: 'frameref-1', source: 'dsh', summary: '需要按 Frame 判断', class: 'decide', priority: 2 };
    assert.equal((await ingestRequest(req, frame, ledger)).kind, 'held');
    let judgeCalls = 0;
    const now = new Date('2026-12-16T10:00:00.000Z');
    const evaluated = await evaluateHeldRequests({ ledger, frame, now, readyNow: () => true, judgeFn: async () => { judgeCalls++; return judgeSnapshot; } });
    assert.equal(evaluated.evaluated, 1);
    const events = ledger.all();
    const judgeEvent = events.find(e => e.kind === 'judge' && e.requestId === req.id) as any;
    const evalEvent = events.find(e => e.kind === 'held_eval' && e.requestId === req.id) as any;
    assert.deepEqual(judgeEvent.frameRef, frameReference(frame));
    assert.deepEqual(evalEvent.frameRef, frameReference(frame));
    assert.match(judgeEvent.frameRef.hash, /^[0-9a-f]{64}$/);
    assert.deepEqual(heldState(events).items.find(i => i.id === req.id)?.frameRef, frameReference(frame));

    const originalText = readFileSync(fp, 'utf8');
    writeFileSync(fp, updateFrameContent(originalText, { never: ['noise', 'changed-boundary'] }), 'utf8');
    const changed = loadFrame(fp);
    assert.notEqual(changed.version, frame.version);
    assert.notEqual(frameReference(changed).hash, frameReference(frame).hash);
    const beforeBlocked = ledger.all().length;
    const blockedRelease = releaseHeldRequests({ ledger, frame: changed, now });
    assert.equal(blockedRelease.released, 0, 'a mismatched Frame cannot release the stored judgement');
    assert.equal(blockedRelease.blocked, 1);
    assert.equal(blockedRelease.skipped, 1);
    assert.equal(ledger.all().length, beforeBlocked, 'blocked release writes no allocation, prepared, release or needs_repair event');
    assert.equal(ledger.all().some(e => e.kind === 'held_transition' && e.requestId === req.id), false);
    const blockedState = heldState(ledger.all());
    assert.equal(blockedState.items.find(i => i.id === req.id)?.evaluated, true, 'blocked item stays held with its old evaluation');
    assert.equal(blockedState.items.find(i => i.id === req.id)?.frameRef?.version, frame.version);
    const status = statusPayload(ledger, fp) as any;
    assert.equal(status.held.count, 1);
    assert.equal(status.held.evaluated, 1);
    assert.equal(status.held.releaseBlocked, 1);
    assert.equal(status.held.items[0].releaseBlocked, true);
    assert.equal(status.held.items[0].releaseBlockedReason, 'frame_changed');
    assert.equal(status.held.items[0].frameRef.version, frame.version);

    const auto = await advanceHeldRequests({ ledger, frame: changed, readyNow: () => true, judgeFn: async () => { judgeCalls++; throw new Error('must not re-judge a blocked preview'); }, now, limit: 4 });
    assert.equal(auto.released, 0, 'auto-advance also fails closed');
    assert.equal(auto.errors, 0, 'a Frame mismatch is not a needs-repair error');
    assert.equal(judgeCalls, 1, 'no automatic re-judge after a mismatch');
    assert.equal(ledger.all().some(e => e.kind === 'held_release' && e.requestId === req.id), false);

    writeFileSync(fp, originalText, 'utf8');
    const restored = loadFrame(fp);
    const released = releaseHeldRequests({ ledger, frame: restored, now });
    assert.equal(released.released, 1, 'restoring the original Frame allows the stored evaluation to be released');
    assert.equal(released.blocked, 0);
    assert.equal(judgeCalls, 1, 'release still reuses the stored Judge');
    const after = ledger.all();
    assert.ok(after.some(e => e.kind === 'held_release' && e.requestId === req.id));
    const allocation = after.find((e): e is any => e.kind === 'allocation' && e.allocation.requestIds.includes(req.id));
    assert.ok(allocation);
    const prepared = after.find((e): e is any => e.kind === 'prepared' && e.requestId === req.id);
    if (prepared) assert.deepEqual(prepared.frameRef, frameReference(restored));
    assert.equal(heldState(after).newHeld, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
  }
});

test('held release fails closed for missing or conflicting FrameRefs, and FrameRef hashing catches unversioned edits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-frameref-legacy-'));
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = mockConfig(dir);
  try {
    const fp = join(dir, 'frame.md');
    const frame = allDayFrame(dir);
    const raw = readFileSync(fp, 'utf8');
    const editedText = updateFrameContent(raw, { never: ['noise', 'edited-without-bump'] }).replace(/(^|\n)version:\s*\d+/g, '$1version: ' + frame.version);
    const edited = parseFrameContent(editedText);
    assert.equal(edited.version, frame.version, 'simulated manual edit keeps the YAML version');
    assert.notEqual(frameReference(edited).hash, frameReference(frame).hash, 'hash still detects the content change');
    const currentRef = frameReference(frame);
    const granted = parseFrameContent(updateFrameContent(raw, { capabilityGrants: [{ id: 'm10.source_return', grantedBy: 'owner' }] }).replace(/(^|\n)version:\s*\d+/g, '$1version: ' + frame.version));
    assert.notEqual(frameReference(granted).hash, currentRef.hash, 'a capability grant change changes the Frame identity even without a version bump');
    assert.equal(heldFrameCheck({ frameRef: currentRef, judgeFrameRef: currentRef }, granted).code, 'frame_changed', 'held release fails closed when only the capability grant changed');
    const valid = { frameRef: currentRef, judgeFrameRef: currentRef };
    assert.equal(heldFrameCheck(valid, frame).blocked, false);
    const conflicting = heldFrameCheck({ frameRef: currentRef, judgeFrameRef: { ...currentRef, hash: '0'.repeat(64) } }, frame);
    assert.equal(conflicting.blocked, true);
    assert.equal(conflicting.code, 'frame_ref_inconsistent');
    assert.equal(heldFrameCheck({ frameRef: currentRef }, frame).code, 'frame_ref_missing', 'a held-only ref cannot vouch for the Judge');
    assert.equal(heldFrameCheck({ judgeFrameRef: currentRef }, frame).code, 'frame_ref_missing', 'a Judge-only ref cannot vouch for the held preview');

    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    const at = '2026-12-10T00:00:00.000Z';
    const storedAlloc = (id: string) => ({ requestIds: [id], disposition: 'accept' as const, release: 'wait' as const, execution: 'n/a' as const, form: 'now' as const, priority: 2, visibility: 'surfaced' as const, mergedFrom: [], priorRefs: [], reason: 'stored preview', decidedAt: at });
    const addHeld = (id: string, judgeRef: any, evalRef: any) => {
      const request: AttentionRequest = { id, source: 'dsh', summary: id, class: 'decide', priority: 2 };
      ledger.appendAll([
        { kind: 'request_received', at, request },
        { kind: 'held', at: '2026-12-10T00:00:01.000Z', requestId: id, reason: 'model_unavailable' },
        { kind: 'judge', at: '2026-12-10T00:00:02.000Z', requestId: id, judged: judgeSnapshot, ...(judgeRef ? { frameRef: judgeRef } : {}) },
        { kind: 'held_eval', at: '2026-12-10T00:00:02.000Z', requestId: id, allocation: storedAlloc(id), ...(evalRef ? { frameRef: evalRef } : {}) },
      ]);
    };
    addHeld('frameref-legacy', undefined, undefined);
    addHeld('frameref-judge-only', currentRef, undefined);
    addHeld('frameref-eval-only', undefined, currentRef);
    addHeld('frameref-conflict', currentRef, { ...currentRef, hash: 'f'.repeat(64) });
    const before = ledger.all().length;
    const res = releaseHeldRequests({ ledger, frame });
    assert.equal(res.released, 0, 'legacy evaluation without both FrameRefs is not released under an unknown contract');
    assert.equal(res.blocked, 4);
    assert.equal(ledger.all().length, before);
    const status = statusPayload(ledger, fp) as any;
    assert.equal(status.held.releaseBlocked, 4, 'status and release agree on every malformed/conflicting item');
    const item = (id: string) => status.held.items.find((i: any) => i.id === id);
    assert.equal(item('frameref-legacy').releaseBlockedReason, 'frame_ref_missing');
    assert.equal(item('frameref-judge-only').releaseBlockedReason, 'frame_ref_missing', 'held_eval missing its own ref is not backfilled from Judge');
    assert.equal(item('frameref-eval-only').releaseBlockedReason, 'frame_ref_missing', 'Judge missing its ref is not backfilled from held_eval');
    assert.equal(item('frameref-conflict').releaseBlockedReason, 'frame_ref_inconsistent');
    assert.equal(heldState(ledger.all()).items.every(i => i.evaluated), true, 'blocked items stay held');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
  }
});

test('held evaluation, release and legacy adoption re-read the live Frame after model awaits and never commit or release a stale contract', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-held-live-frame-'));
  try {
    const fp = join(dir, 'frame.md');
    const frame = allDayFrame(dir);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    const now = new Date('2026-12-16T10:00:00.000Z');
    const newReq: AttentionRequest = { id: 'race-new', source: 'dsh', summary: 'new held race', class: 'decide', priority: 2 };
    const legacyReq: AttentionRequest = { id: 'race-legacy', source: 'dsh', summary: 'legacy race', class: 'decide', priority: 2 };
    ledger.appendAll([
      { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: newReq },
      { kind: 'held', at: '2026-12-10T00:00:01.000Z', requestId: newReq.id, reason: 'model_unavailable' },
      { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: legacyReq },
      { kind: 'allocation', at: '2026-12-10T00:00:00.000Z', allocation: { requestIds: [legacyReq.id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: ATTN_UNAVAILABLE_REASON, decidedAt: '2026-12-10T00:00:00.000Z' } },
    ]);
    const initialEvents = ledger.all().length;
    let calls = 0;
    const frameNow = () => loadFrame(fp);
    const flippingJudge = async () => {
      calls++;
      writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { never: ['noise', 'race-boundary-' + calls] }), 'utf8');
      return judgeSnapshot;
    };
    const first = await advanceHeldRequests({ ledger, frame, frameNow, readyNow: () => true, judgeFn: flippingJudge, limit: 4, now });
    assert.equal(first.evaluated, 0, 'a Frame switch during Judge leaves the new held item for a later tick');
    assert.equal(first.released, 0);
    assert.equal(first.adoptedLegacy, 0, 'a Frame switch during adoption leaves legacy held for a later tick');
    assert.equal(first.errors, 0, 'a Frame switch is not turned into needs_repair');
    assert.equal(calls, 2, 'each model path judged from its then-current Frame before detecting the change');
    assert.equal(ledger.all().length, initialEvents, 'no judge, held_eval, allocation, prepared or held_transition was committed from either stale await');
    const stateAfterRace = heldState(ledger.all());
    assert.equal(stateAfterRace.items.find(i => i.id === 'race-new')?.evaluated, false);
    assert.equal(stateAfterRace.items.find(i => i.id === 'race-legacy')?.legacy, true);

    const latest = loadFrame(fp);
    const latestRef = frameReference(latest);
    const stableJudge = async () => judgeSnapshot;
    const second = await advanceHeldRequests({ ledger, frame, frameNow, readyNow: () => true, judgeFn: stableJudge, limit: 4, now });
    assert.equal(second.errors, 0);
    assert.equal(second.evaluated, 1, 'the next tick evaluates against the latest Frame');
    assert.equal(second.released, 1);
    assert.equal(second.adoptedLegacy, 1);
    const events = ledger.all();
    const judgeEvents = events.filter((e): e is any => e.kind === 'judge');
    assert.equal(judgeEvents.length, 2);
    for (const event of judgeEvents) assert.deepEqual(event.frameRef, latestRef, 'both Judge events carry the Frame actually used after the switches');
    const heldEval = events.find((e): e is any => e.kind === 'held_eval' && e.requestId === newReq.id);
    assert.deepEqual(heldEval.frameRef, latestRef);
    for (const event of events.filter((e): e is any => e.kind === 'prepared')) {
      assert.ok(event.frameRef, 'every prepared event is bound to a Frame');
      assert.deepEqual(event.frameRef, latestRef);
    }
    assert.equal(heldState(events).items.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});