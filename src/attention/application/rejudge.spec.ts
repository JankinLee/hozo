import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { Ledger } from '../infrastructure/ledger.js';
import { writeFrame } from './bootstrap.js';
import { loadFrame } from './frame.js';
import { ingestRequest } from './ingest.js';
import { rejudgeById } from './rejudge.js';
import { cutIntegrityIssues } from '../core/distinction.js';
import { surfacePayload } from '../transport/ui-read-model.js';
import { normalizeDshEvent } from '../adapters/integrations/dsh.js';
import type { AttentionRequest, JudgeSnapshot } from '../core/types.js';

function dshReq(turn: number, summary: string, minute: number): AttentionRequest {
  return {
    id: 'dsh:sess-r18:turn_end:' + turn, source: 'dsh', summary, class: 'outcome', priority: 1,
    kind: 'status', provenance: 'agent_output', receivedAt: new Date(2026, 11, 18, 10, minute, 0).toISOString(),
  };
}

test('R18: rejudge merged DSH burst anchor preserves requestIds/mergedFrom/suffix and latest summary; cuts and surface stay valid', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-rejudge-r18-'));
  try {
  const fp = join(dir, 'work.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const frame = loadFrame(fp);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const t1 = dshReq(1, 'first turn summary', 10);
  const t2 = dshReq(2, 'second turn summary', 11);
  const t3 = dshReq(3, 'latest merged ask turn 3', 12);
  assert.equal((await ingestRequest(t1, frame, ledger)).kind, 'ingested');
  const m2 = await ingestRequest(t2, frame, ledger);
  assert.equal(m2.kind, 'merged'); if (m2.kind === 'merged') assert.equal(m2.burst, true);
  const m3 = await ingestRequest(t3, frame, ledger);
  assert.equal(m3.kind, 'merged'); if (m3.kind === 'merged') assert.equal(m3.burst, true);
  const before = [...ledger.all()].reverse().find((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(t1.id))!.allocation;
  assert.deepEqual(before.requestIds, [t1.id, t2.id, t3.id]);
  assert.deepEqual(before.mergedFrom, [t2.id, t3.id]);
  assert.match(before.reason, /DSH burst coalesce/);
  assert.deepEqual(cutIntegrityIssues(ledger.all()), [], 'precondition: merged ledger is valid');

  let seenSummary = '';
  const judged: JudgeSnapshot = {
    class: 'decide', priority: 2, kind: 'decision',
    v: { disagreement: 0.4, monitor: 0.2, option: 0.2, risk: 0.2 },
    form: 'now', rationale: 'r18 rejudge fake judge', origin: 'llm',
  };
  const out = await rejudgeById({
    id: t1.id, ledger, frame, now: new Date('2026-12-18T11:00:00+08:00'),
    judge: async (request) => { seenSummary = request.summary; return judged; },
  });
  assert.equal(seenSummary, 'latest merged ask turn 3', 'rejudge must use latest anchor snapshot summary');
  assert.deepEqual(out.allocation.requestIds, [t1.id, t2.id, t3.id], 'merged requestIds preserved');
  assert.deepEqual(out.allocation.mergedFrom, [t2.id, t3.id], 'mergedFrom preserved');
  assert.equal(out.allocation.revision, (before.revision ?? 1) + 1);
  assert.match(out.allocation.reason, /DSH burst coalesce/, 'DSH burst reason suffix preserved');
  assert.equal(out.allocation.reason.split(' | ').filter(p => p === 'DSH burst coalesce').length, 1, 'suffix not duplicated');
  assert.equal(out.request.id, t1.id);
  assert.equal(out.request.summary, 'latest merged ask turn 3');
  assert.equal(out.judged.origin, 'llm');
  const latestDist = [...ledger.all()].reverse().find((e): e is Extract<typeof e, { kind: 'distinction' }> => e.kind === 'distinction')!.distinction;
  assert.ok(latestDist.cutI?.inside.includes('mergedFrom=' + t2.id + ',' + t3.id), 'cutI records merged ids');
  assert.deepEqual(cutIntegrityIssues(ledger.all()), [], 'no cut integrity issues / needsRepair after rejudge');
  const sp = surfacePayload(ledger, frame, new Date('2026-12-18T11:05:00+08:00'));
  assert.equal(sp.groups.find((g: any) => g.id === 'needsRepair')?.items.length ?? 0, 0, 'surface has no needsRepair items');
  assert.ok(sp.groups.flatMap((g: any) => g.items).some((i: any) => i.id === t1.id), 'anchor still represented on surface');

  // Rejudging via a merged member id must resolve to the same anchor allocation, not orphan the anchor.
  let seenMemberSummary = '';
  const second = await rejudgeById({
    id: t2.id, ledger, frame, now: new Date('2026-12-18T11:01:00+08:00'),
    judge: async (request) => { seenMemberSummary = request.summary; return judged; },
  });
  assert.equal(second.id, t1.id, 'member id rejudge normalizes to anchor');
  assert.equal(seenMemberSummary, 'latest merged ask turn 3');
  assert.deepEqual(second.allocation.requestIds, [t1.id, t2.id, t3.id]);
  assert.deepEqual(second.allocation.mergedFrom, [t2.id, t3.id]);
  assert.deepEqual(cutIntegrityIssues(ledger.all()), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejudge of a merged burst anchor judges from the complete merged evidenceText and preserves it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-rejudge-evidence-'));
  try {
  const fp = join(dir, 'work.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const frame = loadFrame(fp);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const mk = (turn: number, minute: number, text: string): AttentionRequest => {
    const r = normalizeDshEvent({ kind: 'turn_end', session_id: 'sess-rejudge-evidence', turn, reason: { kind: 'completed' }, text });
    if (!r) throw new Error('normalizeDshEvent returned null');
    r.receivedAt = new Date(2026, 11, 18, 10, minute, 0).toISOString();
    return r;
  };
  const firstText = 'turn one ' + 'A'.repeat(450) + ' REJUDGE_FIRST_TAIL';
  const secondText = 'turn two ' + 'B'.repeat(450) + ' REJUDGE_SECOND_TAIL';
  const t1 = mk(1, 10, firstText);
  const t2 = mk(2, 11, secondText);
  assert.equal((await ingestRequest(t1, frame, ledger)).kind, 'ingested');
  assert.equal((await ingestRequest(t2, frame, ledger)).kind, 'merged');
  let seenEvidence = '';
  const judged: JudgeSnapshot = {
    class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.4, monitor: 0.2, option: 0.2, risk: 0.2 },
    form: 'now', rationale: 'evidence rejudge', origin: 'llm',
  };
  const out = await rejudgeById({
    id: t1.id, ledger, frame, now: new Date('2026-12-18T11:00:00+08:00'),
    judge: async (request) => { seenEvidence = request.evidenceText ?? ''; return judged; },
  });
  assert.match(seenEvidence, /REJUDGE_FIRST_TAIL/, 'rejudge sees the merged anchor full evidence');
  assert.match(seenEvidence, /REJUDGE_SECOND_TAIL/);
  assert.equal(seenEvidence, out.request.evidenceText, 'rejudge result keeps evidenceText');
  assert.equal(out.request.summary, t2.summary, 'the summary stays the latest display preview');
  const latestSnapshot = [...ledger.all()].reverse().find((e): e is Extract<typeof e, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === t1.id)!.request;
  assert.equal(latestSnapshot.evidenceText, seenEvidence, 'the ledger anchor snapshot still carries the full merged evidence after rejudge');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R18 race: concurrent burst merge during awaited judge is rebased; no stale rev, no needsRepair, clock sampled after await', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-rejudge-r18-race-'));
  try {
  const fp = join(dir, 'work.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const frame = loadFrame(fp);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const mk = (turn: number, minute: number): AttentionRequest => ({
    id: 'dsh:sess-r18-race:turn_end:' + turn, source: 'dsh', summary: 'turn ' + turn + ' evolving ask',
    class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output',
    receivedAt: new Date(2026, 11, 18, 10, minute, 0).toISOString(),
  });
  const t1 = mk(1, 10), t2 = mk(2, 11), t3 = mk(3, 12), t4 = mk(4, 13);
  for (const t of [t1, t2, t3]) assert.equal((await ingestRequest(t, frame, ledger)).kind, t === t1 ? 'ingested' : 'merged');
  let concurrentKind = ''; let concurrentBurst = false; let afterAwait = 0;
  const judged: JudgeSnapshot = {
    class: 'decide', priority: 2, kind: 'decision',
    v: { disagreement: 0.4, monitor: 0.2, option: 0.2, risk: 0.2 },
    form: 'now', rationale: 'race probe', origin: 'llm',
  };
  const out = await rejudgeById({
    id: t1.id, ledger, frame,
    judge: async () => {
      const ir = await ingestRequest(t4, frame, ledger);
      if (ir.kind === 'merged') { concurrentKind = ir.kind; concurrentBurst = ir.burst === true; }
      await new Promise(resolve => setTimeout(resolve, 25));
      afterAwait = Date.now();
      return judged;
    },
  });
  assert.equal(concurrentKind, 'merged', 'turn4 really merged during the awaited judge');
  assert.equal(concurrentBurst, true);
  const events = ledger.all();
  const allAllocs = events.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(t1.id)).map(e => e.allocation);
  const revs = allAllocs.map(a => a.revision);
  assert.equal(new Set(revs).size, revs.length, 'no duplicate/stale allocation revisions');
  const latest = [...events].reverse().find((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(t1.id))!.allocation;
  assert.deepEqual(latest.requestIds, [t1.id, t2.id, t3.id, t4.id], 'latest keeps concurrent turn4');
  assert.deepEqual(latest.mergedFrom, [t2.id, t3.id, t4.id]);
  assert.deepEqual(out.allocation.requestIds, [t1.id, t2.id, t3.id, t4.id], 'rejudge result contains concurrent merge member');
  assert.deepEqual(out.allocation.mergedFrom, [t2.id, t3.id, t4.id]);
  assert.equal(out.request.summary, t4.summary, 'rebased on the latest merged anchor snapshot');
  assert.equal(out.allocation.revision, latest.revision, 'rejudge committed after the concurrent merge revision');
  assert.equal(allAllocs.filter(a => a.revision === out.allocation.revision).length, 1, 'one allocation per revision');
  assert.equal(out.allocation.decidedAt, latest.decidedAt);
  assert.ok(Date.parse(out.allocation.decidedAt) >= afterAwait, 'clock sampled after awaited judge (not request-start time)');
  assert.deepEqual(cutIntegrityIssues(events), []);
  const sp = surfacePayload(ledger, frame, new Date('2026-12-18T11:05:00+08:00'));
  assert.equal(sp.groups.find((g: any) => g.id === 'needsRepair')?.items.length ?? 0, 0, 'no needsRepair after concurrent merge + rejudge');
  assert.ok(sp.groups.flatMap((g: any) => g.items).some((i: any) => i.id === t1.id), 'anchor represented on surface');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R18 race: concurrent merge during awaited LLM prepare is rebased before append (no stale allocation)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-rejudge-r18-prep-race-'));
  try {
  const fp = join(dir, 'work.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const frame = loadFrame(fp);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const mk = (turn: number, minute: number): AttentionRequest => ({
    id: 'dsh:sess-r18-prep-race:turn_end:' + turn, source: 'dsh', summary: 'prep race turn ' + turn,
    class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output',
    receivedAt: new Date(2026, 11, 18, 10, minute, 0).toISOString(),
  });
  const t1 = mk(1, 10), t2 = mk(2, 11), t3 = mk(3, 12), t4 = mk(4, 13);
  for (const t of [t1, t2, t3]) await ingestRequest(t, frame, ledger);
  const judged: JudgeSnapshot = {
    class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.4, monitor: 0.2, option: 0.2, risk: 0.2 },
    form: 'now', rationale: 'prep race', origin: 'llm',
  };
  let prepareCalls = 0;
  const out = await rejudgeById({
    id: t1.id, ledger, frame, judge: async () => judged,
    prepareLlm: async (request) => {
      prepareCalls++;
      if (prepareCalls === 1) { const ir = await ingestRequest(t4, frame, ledger); assert.equal(ir.kind, 'merged'); }
      return { requestId: request.id, kind: 'decision_brief', content: 'race-safe prepared', createdAt: new Date().toISOString() };
    },
  });
  assert.equal(prepareCalls, 2, 'first commit try detected the merge and rebased before retrying prepare');
  assert.deepEqual(out.allocation.requestIds, [t1.id, t2.id, t3.id, t4.id]);
  assert.deepEqual(out.allocation.mergedFrom, [t2.id, t3.id, t4.id]);
  const events = ledger.all();
  const revs = events.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(t1.id)).map(e => e.allocation.revision);
  assert.equal(new Set(revs).size, revs.length, 'no duplicate revision from stale prepared path');
  assert.deepEqual(cutIntegrityIssues(events), []);
  const sp = surfacePayload(ledger, frame, new Date('2026-12-18T11:05:00+08:00'));
  assert.equal(sp.groups.find((g: any) => g.id === 'needsRepair')?.items.length ?? 0, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R18 race: divergent change during awaited judge throws without appending a stale allocation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-rejudge-r18-conflict-'));
  try {
  const fp = join(dir, 'work.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const frame = loadFrame(fp);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const req: AttentionRequest = { id: 'r-conflict', source: 'test', summary: 'conflicting change', class: 'decide', priority: 2 };
  assert.equal((await ingestRequest(req, frame, ledger)).kind, 'ingested');
  const beforeAllocs = ledger.all().filter(e => e.kind === 'allocation').length;
  const beforeJudges = ledger.all().filter(e => e.kind === 'judge').length;
  const judged: JudgeSnapshot = {
    class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.4, monitor: 0.2, option: 0.2, risk: 0.2 },
    form: 'now', rationale: 'conflict probe', origin: 'llm',
  };
  await assert.rejects(
    () => rejudgeById({
      id: req.id, ledger, frame,
      judge: async () => { ledger.append({ kind: 'defer', at: new Date().toISOString(), requestId: req.id }); return judged; },
    }),
    /rejudge conflict: ledger changed during rejudge/,
  );
  assert.equal(ledger.all().filter(e => e.kind === 'allocation').length, beforeAllocs, 'no stale allocation appended after divergent change');
  assert.equal(ledger.all().filter(e => e.kind === 'judge').length, beforeJudges, 'no judge event appended after divergent change');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejudge commits deferred exposure only with the batch and aborts cleanly on readiness loss', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-rejudge-exposure-'));
  try {
  const fp = join(dir, 'work.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const frame = loadFrame(fp);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const req: AttentionRequest = { id: 'rejudge-exp', source: 'test', summary: 'decision', class: 'decide', priority: 2 };
  assert.equal((await ingestRequest(req, frame, ledger)).kind, 'ingested');
  const judged: JudgeSnapshot = { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: .4, monitor: .2, option: .2, risk: .2 }, form: 'now', rationale: 'rejudge', origin: 'llm' };
  const exposureOut: { judge?: { memoryIds: string[]; at: string }; prepare?: { memoryIds: string[]; at: string } } = {};
  const out = await rejudgeById({
    id: req.id, ledger, frame, exposureOut,
    judge: async () => { exposureOut.judge = { memoryIds: ['mem_judge'], at: new Date().toISOString() }; return judged; },
    prepareLlm: async (request) => { exposureOut.prepare = { memoryIds: ['mem_prepare'], at: new Date().toISOString() }; return { requestId: request.id, kind: 'decision_brief', content: 'LLM prepared', createdAt: new Date().toISOString(), engine: 'llm' } as any; },
  });
  assert.equal(out.prepared.engine, 'llm');
  const exposures = ledger.all().filter((e): e is Extract<typeof e, { kind: 'memory_exposure' }> => e.kind === 'memory_exposure' && e.requestId === req.id);
  assert.deepEqual(exposures.map(e => e.stage).sort(), ['judge', 'prepare'], 'both exposures are committed with the rejudge batch');
  const beforeCount = ledger.all().length;
  let checks = 0;
  await assert.rejects(() => rejudgeById({
    id: req.id, ledger, frame, exposureOut: {},
    readyNow: () => { checks++; return checks === 1; },
    judge: async () => { return judged; },
  }), /Hozo not ready/);
  assert.equal(ledger.all().length, beforeCount, 'readiness loss after judge appends nothing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});