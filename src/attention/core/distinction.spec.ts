import test from 'node:test';
import assert from 'node:assert/strict';
import { attachDistinction, buildDistinction, resolveDistinction } from './distinction.js';
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot } from './types.js';

const request: AttentionRequest = { id: "r1", source: "test", summary: "x", class: "decide", priority: 2 };
const frame: Frame = { domain: "work", version: 6, status: "active", todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
const allocation: Allocation = { requestIds: ["r1"], disposition: "accept", release: "wait", execution: "n/a", form: "now", priority: 2, visibility: "surfaced", mergedFrom: [], priorRefs: [], bucket: "exception", revision: 1, reason: "decide", decidedAt: "2026-12-14T00:00:00Z" };

test('buildDistinction records the allocation cut', () => {
  const d = buildDistinction(request, frame, allocation);
  assert.equal(d.id, "cut:r1:1");
  assert.equal(d.cut, "allocation");
  assert.equal(d.frameRef, "work@6");
  assert.equal(d.basis, "rule");
  assert.ok(d.inside.some(x => x.includes("class=decide")));
  assert.deepEqual(d.outside, []);
  assert.ok(d.cutR?.inside.includes('source=test'));
  assert.ok(d.cutI?.inside.includes('id=r1'));
  assert.ok(d.cutJ?.inside.some(x => x.includes('disposition=accept')));
  assert.ok(d.cutH?.inside.includes('frame=work@6'));
  assert.ok(d.cutH?.inside.includes('goal=none'));
});

test('attachDistinction sets cutRef on the allocation', () => {
  const a = { ...allocation, revision: 2 };
  const d = attachDistinction(request, frame, a, "llm");
  assert.equal(a.cutRef, d.id);
  assert.equal(d.id, "cut:r1:2");
  assert.equal(d.basis, "llm");
});

test('defer records outside form=now', () => {
  const d = buildDistinction(request, frame, { ...allocation, form: "defer" });
  assert.deepEqual(d.outside, ["form=now"]);
  assert.deepEqual(d.cutJ?.outside, ['form=now']);
  assert.deepEqual(d.cutJ?.withheld, []);
});

test('cut_J carries judge provenance and refs', () => {
  const a = { ...allocation };
  const judged = { class: 'decide' as const, priority: 2, v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now' as const, rationale: 'because judged' };
  const d = attachDistinction(request, frame, a, 'llm', { judge: judged, judgeRef: 'judge:r1:t' });
  assert.equal(d.basis, 'llm');
  assert.equal(d.judge?.rationale, 'because judged');
  assert.ok(d.cutJ?.basis.includes('judge'));
  assert.ok(d.cutJ?.refs?.includes('judge:r1:t'));
  assert.ok(d.cutJ?.inside.some(v => v.includes('judgeRationale=because judged')));
  assert.ok(d.cutR?.refs?.length && d.cutI?.refs?.length && d.cutH?.refs?.length);
});

test('cut resolution fails closed on missing, mismatched, stale and incomplete cuts', () => {
  const a = { ...allocation };
  const d = attachDistinction(request, frame, a);
  const byId = new Map([[d.id, d]]);
  assert.equal(resolveDistinction(a, 'r1', byId).ok, true);
  assert.equal(resolveDistinction({ ...a, cutRef: 'cut:r1:999' }, 'r1', byId).ok, false);
  assert.equal(resolveDistinction(a, 'r2', byId).ok, false);
  assert.equal(resolveDistinction({ ...a, revision: 2 }, 'r1', byId).ok, false);
  const incomplete = { ...d, cutH: undefined };
  assert.equal(resolveDistinction(a, 'r1', new Map([[d.id, incomplete]])).ok, false);
});

test('judge semantic boundary and matched item are carried in cutJ for audit', () => {
  const judge: JudgeSnapshot = { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'never', boundary: 'never', boundaryItem: '情绪营销大于干货的技术推文' };
  const d = buildDistinction(request, frame, allocation, 'llm', { judge });
  assert.ok(d.cutJ?.inside.includes('judgeBoundary=never:情绪营销大于干货的技术推文'));
});
