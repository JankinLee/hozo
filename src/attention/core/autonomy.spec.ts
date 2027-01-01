import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autonomyAllows, autonomyAudit, autonomyTransitionError, deriveAutonomyEvidence, describeAutonomy, describeCapabilities, effectiveAutonomyLevel } from './autonomy.js';
import { route as routeImpl } from './router.js';
import { EMPTY_AUTONOMY_CALIBRATION } from './types.js';
const route = (request: any, frame: any, now?: any, spend?: any, judged?: any) => routeImpl(request, frame, now, spend, judged, EMPTY_AUTONOMY_CALIBRATION);
import { policyHitStats } from '../application/policy.js';
import { ingestRequest } from '../application/ingest.js';
import { decideAllocation } from '../application/autonomy-decision.js';
import { Ledger } from '../infrastructure/ledger.js';
import { loadFrame, parseFrameContent, updateFrameContent } from '../application/frame.js';
import { writeFrame } from '../application/bootstrap.js';
import { autonomyTransactionPath, recoverAutonomyTransaction, sha256Text } from '../application/autonomy-recovery.js';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AttentionRequest, Frame, JudgeSnapshot, LedgerEvent } from './types.js';

const frame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: ['never-match'], notManaged: [], windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep' }], priorityRules: [], raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-06'] } };
const req: AttentionRequest = { id: 'a1', source: 'test', summary: 'neutral', class: 'signal', priority: 1 };
const neverReq: AttentionRequest = { ...req, summary: 'never-match' };
const outcomeJudge: JudgeSnapshot = {
  class: 'outcome', priority: 1, kind: 'status',
  v: { disagreement: 0.1, monitor: 0.5, option: 0.1, risk: 0.1 }, form: 'defer', rationale: 'llm judged outcome',
};

test('A_hozo autonomy: default level is 3 (highest); explicit levels still gate capabilities', () => {
  assert.equal(effectiveAutonomyLevel(frame), 3);
  assert.equal(autonomyAllows(frame, 'self_heal'), true);
  assert.equal(autonomyAllows({ ...frame, autonomy: { level: 1 } }, 'prepare_context'), true);
  assert.equal(autonomyAllows({ ...frame, autonomy: { level: 1 } }, 'self_heal'), false);
  assert.equal(autonomyAllows({ ...frame, autonomy: { level: 2 } }, 'self_heal'), true);
  assert.equal(autonomyAllows({ ...frame, autonomy: { level: 3 } }, 'bounded_act'), true);
  assert.deepEqual(autonomyAudit({ ...frame, autonomy: { level: 0 } }, 'self_heal'), { level: 0, capability: 'self_heal', allowed: false });
});

test('A_hozo autonomy: any level may be chosen in either direction; evidence stays descriptive; no static evidence threshold', () => {
  assert.equal(autonomyTransitionError(undefined, { level: 3, evidence: { samples: 10, regretRate: 0.05 } }), null, 'default missing autonomy is level 3 and may be granted explicitly');
  assert.equal(autonomyTransitionError({ level: 1 }, { level: 3, evidence: { samples: 10, regretRate: 0.05 } }), null, '1 -> 3 jump allowed');
  assert.equal(autonomyTransitionError({ level: 0 }, { level: 3 }), null, '0 -> 3 jump allowed');
  assert.equal(autonomyTransitionError({ level: 0 }, { level: 2 }), null, '0 -> 2 jump allowed');
  assert.equal(autonomyTransitionError({ level: 3 }, { level: 1 }), null, '3 -> 1 allowed');
  assert.equal(autonomyTransitionError({ level: 2 }, { level: 0 }), null);
  assert.equal(autonomyTransitionError({ level: 1 }, { level: 2 }), null, 'evidence is descriptive, never a gate');
  assert.ok(autonomyTransitionError({ level: 1 }, { level: 2, evidence: { samples: -1 } }));
  assert.ok(autonomyTransitionError({ level: 1 }, { level: 2, evidence: { regretRate: 2 } }));
});



test('autonomy auto evidence: derived only from ledger, distinct samples and inferred signals', () => {
  const evs: LedgerEvent[] = [];
  const mk = (id: string): AttentionRequest => ({ id, source: 'test', summary: id, class: 'signal', priority: 1 });
  evs.push({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: mk('r1') });
  evs.push({ kind: 'request_received', at: '2026-12-16T00:00:01Z', request: mk('r1') });
  for (const id of ['r2', 'r3', 'r4']) evs.push({ kind: 'request_received', at: '2026-12-16T00:00:02Z', request: mk(id) });
  evs.push({ kind: 'defer', at: '2026-12-16T00:01:00Z', requestId: 'r2' });
  evs.push({ kind: 'ignore', at: '2026-12-16T00:02:00Z', requestId: 'r3' });
  const derived = deriveAutonomyEvidence(evs, new Date('2026-12-16T05:00:00Z'));
  assert.equal(derived.samples, 4, 'duplicate request_received counts once');
  assert.equal(derived.regretRequests, 2);
  assert.equal(derived.regretRate, 0.5);
  assert.deepEqual(derived.regretSignals, { defer: 1, ignore: 1 });
  assert.equal(derived.derivedAt, '2026-12-16T05:00:00.000Z');
  const cleanEvents: LedgerEvent[] = ['r1', 'r2', 'r3', 'r4'].map(id => ({ kind: 'request_received' as const, at: '2026-12-16T00:00:00Z', request: mk(id) }));
  const cleanEvidence = deriveAutonomyEvidence(cleanEvents);
  assert.equal(cleanEvidence.regretRate, 0);
  const described = describeAutonomy({ ...frame, autonomy: { level: 1 } }, evs, new Date('2026-12-16T05:00:00Z'));
  assert.equal(described.autoEvidence.samples, 4);
  assert.equal(described.autoEvidence.regretRate, 0.5);
  assert.equal(described.evidenceGate, null, 'static gate is removed; legacy field is null');
  assert.deepEqual(described.calibration, { holds: [], brief: [] });
  assert.equal(described.nextLevel, 2);
  const withCal = describeAutonomy({ ...frame, autonomy: { level: 1 } }, evs, new Date('2026-12-16T05:00:00Z'), { holds: [{ capability: 'self_heal', memoryId: 'mem_x', source: 'test', expiresAt: '2026-12-30T00:00:00Z', reason: 'test' }], brief: ['held'] });
  assert.equal(withCal.calibration.holds.length, 1);
});

test('A_hozo autonomy: level0 does not auto-prepare context; level1 prepare_context does', async () => {
  const ledger0 = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-auto0-')), 'l.jsonl'));
  const r0 = await ingestRequest(req, { ...frame, autonomy: { level: 0 } }, ledger0);
  assert.equal(r0.kind, 'ingested');
  assert.equal(r0.kind === 'ingested' ? r0.prepared : 'not-ingested', undefined);
  assert.equal(ledger0.all().filter(e => e.kind === 'prepared').length, 0);
  const ledger1 = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-auto1-')), 'l.jsonl'));
  const r1 = await ingestRequest(req, { ...frame, autonomy: { level: 1 } }, ledger1);
  assert.ok(r1.kind === 'ingested' && r1.prepared);
  assert.equal(ledger1.all().filter(e => e.kind === 'prepared').length, 1);
});

test('A_hozo autonomy: level1 cannot auto-handle outcome; level2 low_risk_decide can as no-attention', () => {
  const oreq: AttentionRequest = { ...req, summary: 'PR merged', class: 'outcome' };
  const at1 = route(oreq, { ...frame, autonomy: { level: 1 } }, undefined, undefined, outcomeJudge);
  assert.equal(at1.disposition, 'accept');
  assert.equal(at1.autonomy?.capability, 'low_risk_decide');
  const at2 = route(oreq, { ...frame, autonomy: { level: 2 } }, undefined, undefined, outcomeJudge);
  assert.equal(at2.disposition, 'accept');
  assert.equal(at2.visibility, 'absorbed');
  assert.equal(at2.autonomy?.allowed, true);
  const noJudge = route(oreq, { ...frame, autonomy: { level: 2 } });
  assert.equal(noJudge.disposition, 'accept');
  assert.equal(noJudge.reason, 'outcome unjudged: present for human');
});
test('A_hozo autonomy: outOfScope self-heal stops without level2 and is audited', () => {
  const scoped: Frame = { ...frame, never: [], outOfScope: ['neutral'] };
  const allowed = route(req, { ...scoped, autonomy: { level: 2 } });
  assert.equal(allowed.disposition, 'accept');
  assert.equal(allowed.visibility, 'absorbed');
  assert.equal(allowed.release, 'self_heal');
  assert.equal(allowed.autonomy?.allowed, true);
  const revoked = route(req, { ...scoped, autonomy: { level: 0 } });
  assert.equal(revoked.release, 'wait');
  assert.equal(revoked.disposition, 'accept');
  assert.equal(revoked.visibility, 'surfaced');
  assert.equal(revoked.autonomy?.allowed, false);
  assert.equal(revoked.autonomy?.level, 0);
});

test('A_hozo autonomy: never remains a hard Frame boundary at level0', () => {
  const r = route(neverReq, frame);
  assert.equal(r.disposition, 'reject');
  assert.equal(r.visibility, 'absorbed');
  assert.equal(route(neverReq, { ...frame, autonomy: { level: 2 } }).disposition, 'reject');
});
test('capability status distinguishes implemented, granted, and actual use', () => {
  const at0 = describeCapabilities({ ...frame, autonomy: { level: 0 } });
  const atDefault = describeCapabilities(frame);
  assert.deepEqual(atDefault.filter(x => x.granted).map(x => x.id).sort(), ['low_risk_decide', 'prepare_context', 'self_heal'], 'default level 3 effectively grants implemented A2 capabilities with confirmed policies; reject_pseudo has no consumer and bounded_act still needs an explicit actionGrant');
  assert.equal(atDefault.find(x => x.id === 'bounded_act')?.granted, false);
  assert.equal(at0.length, 4, 'only the four implemented capabilities are reported');
  assert.equal(at0.find(x => x.id === 'prepare_context')?.implemented, true);
  assert.equal(at0.find(x => x.id === 'bounded_act')?.implemented, true);
  assert.ok(at0.every(x => !x.granted));
  const at2 = describeCapabilities({ ...frame, autonomy: { level: 2 } });
  assert.deepEqual(at2.filter(x => x.granted).map(x => x.id).sort(), ['low_risk_decide', 'prepare_context', 'self_heal']);
  assert.equal(at2.find(x => x.id === 'bounded_act')?.granted, false);
  const ev = { kind: 'allocation' as const, at: 't', allocation: { requestIds: ['x'], disposition: 'absorb' as const, release: 'self_heal' as const, execution: 'n/a' as const, form: 'batch' as const, priority: 1, visibility: 'listed' as const, mergedFrom: [], priorRefs: [], decidedAt: '2026-12-15T00:00:00.000Z', reason: 'x', autonomy: { level: 2 as const, capability: 'self_heal', allowed: true } } };
  const used = describeCapabilities({ ...frame, autonomy: { level: 2 } }, [ev]);
  assert.equal(used.find(x => x.id === 'self_heal')?.uses, 1);
  assert.equal(used.find(x => x.id === 'self_heal')?.lastUsedAt, '2026-12-15T00:00:00.000Z');
});

function fakeAllocation(ids: string[], at: string, extra: Record<string, unknown> = {}) {
  return { kind: 'allocation' as const, at, allocation: { requestIds: ids, disposition: 'absorb' as const, release: 'self_heal' as const, execution: 'n/a' as const, form: 'batch' as const, priority: 1, visibility: 'listed' as const, mergedFrom: [], priorRefs: [], decidedAt: at, reason: 'x', autonomy: { level: 2 as const, capability: 'self_heal', allowed: true }, ...extra } };
}

test('capability usage: merge and pull-now revision copies do not double-count autonomous uses', () => {
  const f2: Frame = { ...frame, autonomy: { level: 2 } };
  const a1 = fakeAllocation(['r1'], '2026-12-15T01:00:00.000Z');
  const merged = fakeAllocation(['r1', 'r2'], '2026-12-15T01:05:00.000Z', { mergedFrom: ['r2'], revision: 2, reason: '2:1 merge' });
  const pulled = fakeAllocation(['r1'], '2026-12-15T01:06:00.000Z', { disposition: 'accept', release: 'wait', visibility: 'surfaced', reason: 'user pull now', revision: 3 });
  const d = describeCapabilities(f2, [a1, merged, pulled]);
  assert.equal(d.find(x => x.id === 'self_heal')?.uses, 1);
  assert.equal(d.find(x => x.id === 'self_heal')?.lastUsedAt, '2026-12-15T01:00:00.000Z');
});

test('capability usage: manual/legacy prepared is not counted; explicitly audited prepare_context is', async () => {
  const l0 = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-cap0-')), 'l.jsonl'));
  l0.append({ kind: 'prepared', at: '2026-12-15T01:00:00.000Z', requestId: 'manual-1', prepared: { requestId: 'manual-1', kind: 'brief', content: 'manual', createdAt: '2026-12-15T01:00:00.000Z' } as any });
  assert.equal(describeCapabilities(frame, l0.all()).find(x => x.id === 'prepare_context')?.uses, 0);
  const l1 = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-cap1-')), 'l.jsonl'));
  await ingestRequest(req, { ...frame, autonomy: { level: 1 } }, l1);
  const prep = l1.all().find((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared');
  assert.equal(prep?.prepared.autonomy?.allowed, true);
  assert.equal(describeCapabilities({ ...frame, autonomy: { level: 1 } }, l1.all()).find(x => x.id === 'prepare_context')?.uses, 1);
});

test('capability usage: unknown audits are ignored; timestamps compare numerically', () => {
  const f3: Frame = { ...frame, autonomy: { level: 3 } };
  const typo = fakeAllocation(['r4'], '2026-12-15T01:00:00.000Z', { autonomy: { level: 3, capability: 'not_a_cap', allowed: true } });
  const bad = describeCapabilities(f3, [typo]);
  assert.equal(bad.find(x => x.id === 'bounded_act')?.uses, 0);
  const early = fakeAllocation(['r5'], '2026-12-15T10:00:00+08:00');
  const later = fakeAllocation(['r6'], '2026-12-15T03:00:00Z');
  assert.equal(describeCapabilities(f3, [early, later]).find(x => x.id === 'self_heal')?.lastUsedAt, '2026-12-15T03:00:00Z');
});
test('low-risk autonomy also requires the confirmed P-ATTN-02 policy', () => {
  const outcome: AttentionRequest = { ...req, id: 'outcome-pol', summary: 'PR merged', class: 'outcome' };
  const noPolicy: Frame = { ...frame, raw: {}, autonomy: { level: 2 } };
  const blocked = route(outcome, noPolicy, undefined, undefined, outcomeJudge);
  assert.equal(blocked.disposition, 'accept');
  assert.equal(blocked.autonomy?.allowed, false);
  assert.match(blocked.reason, /policy P-ATTN-02 not confirmed/);
  const otherPolicy: Frame = { ...frame, raw: { policies: ['P-ATTN-08'] }, autonomy: { level: 2 } };
  assert.equal(route(outcome, otherPolicy, undefined, undefined, outcomeJudge).disposition, 'accept');
  const confirmed: Frame = { ...frame, raw: { policies: ['P-ATTN-02'] }, autonomy: { level: 2 } };
  const allowed = route(outcome, confirmed, undefined, undefined, outcomeJudge);
  assert.equal(allowed.disposition, 'accept');
  assert.equal(allowed.visibility, 'absorbed');
  assert.equal(allowed.autonomy?.allowed, true);
  assert.equal(route(outcome, confirmed).disposition, 'accept', 'policy+autonomy without LLM judge still presents to human');
  const scoped: Frame = { ...frame, outOfScope: ['neutral'], raw: {}, autonomy: { level: 2 } };
  assert.equal(route(req, scoped).disposition, 'accept');
  assert.equal(route(req, { ...scoped, raw: { policies: ['P-ATTN-02'] } }).disposition, 'accept');
  assert.equal(route(req, { ...scoped, raw: { policies: ['P-ATTN-02'] } }).visibility, 'absorbed');
});

test('autonomyAllows/audit honor the P-ATTN-02 gate for self_heal and low_risk_decide', () => {
  const p3Only: Frame = { ...frame, raw: { policies: ['P-ATTN-03'] }, autonomy: { level: 2 } };
  const p2: Frame = { ...frame, raw: { policies: ['P-ATTN-02'] }, autonomy: { level: 2 } };
  assert.equal(autonomyAllows(p3Only, 'self_heal'), false);
  assert.equal(autonomyAudit(p3Only, 'self_heal').allowed, false);
  assert.equal(autonomyAllows(p3Only, 'low_risk_decide'), false);
  assert.equal(autonomyAllows(p2, 'self_heal'), true);
  assert.equal(autonomyAudit(p2, 'self_heal').allowed, true);
  assert.equal(autonomyAllows(p2, 'low_risk_decide'), true);
  assert.equal(autonomyAllows({ ...frame, autonomy: { level: 2 } }, 'reject_pseudo'), false);
  assert.ok(!describeCapabilities(frame).some(x => x.id === 'reject_pseudo'), 'unwired reject_pseudo is no longer exposed as a capability');
});

test('describeAutonomy capabilities reflect effective policy and implementation gates', () => {
  const p3Only: Frame = { ...frame, autonomy: { level: 2 }, raw: { policies: ['P-ATTN-03'] } };
  const p2: Frame = { ...frame, autonomy: { level: 2 }, raw: { policies: ['P-ATTN-02'] } };
  assert.deepEqual(describeAutonomy(p3Only).capabilities, ['prepare_context']);
  assert.deepEqual(describeAutonomy(p2).capabilities.slice().sort(), ['low_risk_decide', 'prepare_context', 'self_heal']);
  assert.equal(describeAutonomy(p2).capabilities.includes('reject_pseudo' as any), false);
});

test('describeAutonomy capabilities include bounded_act only when a usable action grant exists', () => {
  const l3NoGrant: Frame = { ...frame, autonomy: { level: 3 }, raw: { policies: ['P-ATTN-02'] } };
  assert.deepEqual(describeAutonomy(l3NoGrant).capabilities.slice().sort(), ['low_risk_decide', 'prepare_context', 'self_heal']);
  const l3Grant: Frame = { ...frame, autonomy: { level: 3, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once' }] }, raw: { policies: ['P-ATTN-02'] } };
  assert.deepEqual(describeAutonomy(l3Grant).capabilities.slice().sort(), ['bounded_act', 'low_risk_decide', 'prepare_context', 'self_heal']);
  const noPolicyGrant: Frame = { ...frame, autonomy: { level: 3, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once' }] }, raw: { policies: ['P-ATTN-03'] } };
  assert.deepEqual(describeAutonomy(noPolicyGrant).capabilities.slice().sort(), ['bounded_act', 'prepare_context']);
});

test('policy hits are appended only for confined policy and aggregate from ledger', async () => {
  const l = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-polhit-')), 'l.jsonl'));
  const oreq: AttentionRequest = { ...req, id: 'outcome-hit', summary: 'PR merged', class: 'outcome' };
  const decision = decideAllocation({ request: oreq, frame: { ...frame, autonomy: { level: 2 } }, events: [], judged: outcomeJudge, now: new Date('2026-12-17T00:00:00.000Z') });
  assert.equal(decision.allocation.policyRef, 'P-ATTN-02');
  l.append({ kind: 'allocation', at: decision.allocation.decidedAt, allocation: decision.allocation });
  l.append({ kind: 'policy_hit', at: decision.allocation.decidedAt, policyId: 'P-ATTN-02', requestId: oreq.id });
  const hits = l.all().filter((e): e is Extract<LedgerEvent, { kind: 'policy_hit' }> => e.kind === 'policy_hit');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].policyId, 'P-ATTN-02');
  const stats = policyHitStats(l.all());
  assert.equal(stats['P-ATTN-02']?.hits, 1);
  assert.ok(stats['P-ATTN-02']?.lastHit);
});
test('granted is effective: missing policy or action grant does not display as granted', () => {
  const f2noPolicy: Frame = { ...frame, raw: {}, autonomy: { level: 2 } };
  assert.equal(describeCapabilities(f2noPolicy).find(x => x.id === 'low_risk_decide')?.granted, false);
  const f3noGrants: Frame = { ...frame, autonomy: { level: 3 } };
  assert.equal(describeCapabilities(f3noGrants).find(x => x.id === 'bounded_act')?.granted, false);
  const f3withGrant: Frame = { ...frame, autonomy: { level: 3, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once' }] } };
  assert.equal(describeCapabilities(f3withGrant).find(x => x.id === 'bounded_act')?.granted, true);
  const expired: Frame = { ...frame, autonomy: { level: 3, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once', expiresAt: '2000-01-01T00:00:00.000Z' }] } };
  assert.equal(describeCapabilities(expired).find(x => x.id === 'bounded_act')?.granted, false);
  const unrelated: Frame = { ...frame, autonomy: { level: 3, actionGrants: [{ capability: 'other.capability', verb: 'allow_once' }] } };
  assert.equal(describeCapabilities(unrelated).find(x => x.id === 'bounded_act')?.granted, false);
  const ambiguous: Frame = { ...frame, autonomy: { level: 3, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once' }, { capability: 'dsh.approval', verb: 'reject' }] } };
  assert.equal(describeCapabilities(ambiguous).find(x => x.id === 'bounded_act')?.granted, false);
  const unconfirmed: Frame = { ...frame, raw: {}, autonomy: { level: 3, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once', policyId: 'P-ATTN-02' }] } };
  assert.equal(describeCapabilities(unconfirmed).find(x => x.id === 'bounded_act')?.granted, false);
});

test('never self_heal release is not granted without confirmed P-ATTN-02', () => {
  const f2noPolicy: Frame = { ...frame, raw: {}, autonomy: { level: 2 } };
  const n = route(neverReq, f2noPolicy);
  assert.equal(n.disposition, 'reject');
  assert.equal(n.release, 'wait');
  const withPolicy = route(neverReq, { ...f2noPolicy, raw: { policies: ['P-ATTN-02'] } });
  assert.equal(withPolicy.release, 'self_heal');
});

test('denied escape does not overwrite an already-allowed low_risk_decide decision', async () => {
  const f: Frame = { ...frame, raw: { policies: ['P-ATTN-02'] }, autonomy: { level: 2 } };
  const l = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-escape-preserve-')), 'l.jsonl'));
  const badOutcome: AttentionRequest = { ...req, id: 'outcome-error-1', summary: 'PR merged', class: 'outcome', kind: 'error' };
  const res = decideAllocation({ request: badOutcome, frame: f, events: [], judged: { ...outcomeJudge, kind: 'error' }, now: new Date('2026-12-17T00:00:00.000Z') });
  assert.equal(res.allocation.disposition, 'accept');
  assert.equal(res.allocation.visibility, 'absorbed');
  assert.equal(res.allocation.autonomy?.capability, 'low_risk_decide');
  assert.equal(res.allocation.autonomy?.allowed, true);
  assert.equal(res.escapes.some(h => h.type === 'attribution'), true);
  l.append({ kind: 'allocation', at: res.allocation.decidedAt, allocation: res.allocation });
  assert.equal(describeCapabilities(f, l.all()).find(x => x.id === 'low_risk_decide')?.uses, 1);
});

test('autonomy ledger mismatch alone is not recovery intent (manual edits and other domains stay authoritative)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-auto-recovery-'));
  const fp = join(dir, 'frame.md'), lp = join(dir, 'l.jsonl');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const before = updateFrameContent(readFileSync(fp, 'utf8'), { autonomy: { level: 1 } });
  writeFileSync(fp, before);
  const l = new Ledger(lp);
  l.append({ kind: 'autonomy', at: '2026-12-15T01:00:00.000Z', action: 'grant', level: 1, by: 'user' });
  l.append({ kind: 'autonomy', at: '2026-12-15T02:00:00.000Z', action: 'revoke', level: 0, by: 'user' });
  assert.equal(recoverAutonomyTransaction(fp, lp), false);
  assert.equal(loadFrame(fp).autonomy?.level, 1);
});

test('explicit per-frame transaction journal resumes a crashed autonomy write and then disappears', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-auto-journal-'));
  const fp = join(dir, 'frame.md'), lp = join(dir, 'l.jsonl');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const before = updateFrameContent(readFileSync(fp, 'utf8'), { autonomy: { level: 1 } });
  writeFileSync(fp, before);
  const afterText = updateFrameContent(before, { autonomy: { level: 0 } });
  const after = parseFrameContent(afterText);
  const txId = 'autonomy_tx_test';
  const events: LedgerEvent[] = [
    { kind: 'frame_changed', at: '2026-12-15T03:00:00.000Z', version: after.version, reason: 'autonomy update', txId },
    { kind: 'autonomy', at: '2026-12-15T03:00:00.000Z', action: 'revoke', level: 0, by: 'user', txId },
  ];
  writeFileSync(autonomyTransactionPath(fp), JSON.stringify({ txId, framePath: fp, ledgerPath: lp, beforeHash: sha256Text(before), afterText, events }));
  assert.equal(loadFrame(fp).autonomy?.level, 1);
  assert.equal(recoverAutonomyTransaction(fp, lp + '-other'), false);
  assert.equal(loadFrame(fp).autonomy?.level, 1);
  assert.equal(recoverAutonomyTransaction(fp, lp), true);
  assert.equal(loadFrame(fp).autonomy?.level, 0);
  assert.equal(new Ledger(lp).all().filter((e: any) => e.txId === txId).length, 2);
  assert.equal(recoverAutonomyTransaction(fp, lp), false);
  assert.equal(loadFrame(fp).autonomy?.level, 0);
});
test('journal CAS rejects recovery after a manual revocation changed the frame', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-auto-journal-cas-'));
  const fp = join(dir, 'frame.md'), lp = join(dir, 'l.jsonl');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const before = updateFrameContent(readFileSync(fp, 'utf8'), { autonomy: { level: 1 } });
  writeFileSync(fp, before);
  const afterText = updateFrameContent(before, { autonomy: { level: 2, evidence: { samples: 3, regretRate: 0.1 } } });
  const after = parseFrameContent(afterText);
  const txId = 'autonomy_tx_cas';
  const events: LedgerEvent[] = [
    { kind: 'frame_changed', at: '2026-12-15T04:00:00.000Z', version: after.version, reason: 'autonomy update', txId },
    { kind: 'autonomy', at: '2026-12-15T04:00:00.000Z', action: 'grant', level: 2, evidence: { samples: 3, regretRate: 0.1 }, by: 'user', txId },
  ];
  writeFileSync(autonomyTransactionPath(fp), JSON.stringify({ txId, framePath: fp, ledgerPath: lp, beforeHash: sha256Text(before), afterText, events }));
  const manual = updateFrameContent(before, { autonomy: { level: 0 } });
  writeFileSync(fp, manual);
  assert.equal(recoverAutonomyTransaction(fp, lp), false);
  assert.equal(loadFrame(fp).autonomy?.level, 0);
  assert.equal(new Ledger(lp).all().length, 0);
  assert.equal(existsSync(autonomyTransactionPath(fp)), true);
});
