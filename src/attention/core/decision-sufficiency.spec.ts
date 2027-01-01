import { test } from 'node:test';
import assert from 'node:assert/strict';
import { route as routeImpl } from './router.js';
import { decideAllocation } from '../application/autonomy-decision.js';
import { buildPreparePrompt, prepareRequest } from '../application/prepare.js';
import { parseJudge, buildJudgePrompt, augmentRequestWithGatheredGrounds } from '../application/judge.js';
import { isDecisionShaped, m10AllowsAutoSourceAction, m10ModeFor, m10SourceReturnEligible, resolveM10SourceReturn, sourceM10FeedbackCapable, renderM10SourceReturn, evidenceBackedUrgent } from './decision-sufficiency.js';
import { Ledger } from '../infrastructure/ledger.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EMPTY_AUTONOMY_CALIBRATION, type AttentionRequest, type Frame, type JudgeSnapshot } from './types.js';
const route = (request: AttentionRequest, frame: Frame, now?: Date, spend?: any, judged?: JudgeSnapshot) => routeImpl(request, frame, now, spend, judged, EMPTY_AUTONOMY_CALIBRATION);

const now = new Date('2026-12-16T10:00:00+08:00');
const baseFrame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [{ id: 'w', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }, priorityRules: [], raw: { preset: 'general', policies: ['P-ATTN-02'] }, autonomy: { level: 2 } };
const specificFrame: Frame = { ...baseFrame, raw: { preset: 'work', policies: ['P-ATTN-02'] } };
const claudePermission: AttentionRequest = { id: 'claude-hook:s1:PermissionRequest:hash:uuid', source: 'claude', summary: 'request approval', class: 'decide', priority: 2, kind: 'decision', sourceRef: { hookEventName: 'PermissionRequest', sessionId: 's1', toolName: 'Bash' } };
const dshApproval: AttentionRequest = { id: 'dsh:approval:a1', source: 'dsh', summary: 'DSH approval', class: 'decide', priority: 2, kind: 'decision', sourceRef: { approvalRequestId: 'a1', sessionId: 's1', toolName: 'bash', m10Feedback: true } };
const dshApprovalOld: AttentionRequest = { ...dshApproval, sourceRef: { approvalRequestId: 'a1', sessionId: 's1', toolName: 'bash' } };
const dshQuestion: AttentionRequest = { id: 'dsh:question:q1', source: 'dsh', summary: 'DSH question', class: 'decide', priority: 2, kind: 'decision', sourceRef: { questionRequestId: 'q1', sessionId: 's1' } };
const dshTurn: AttentionRequest = { id: 'dsh:s1:turn_end:1', source: 'dsh', summary: 'blocked', class: 'decide', priority: 2, kind: 'decision', provenance: 'agent_output', sourceRef: { sessionId: 's1', reasonKind: 'blocked' } };

function judge(overrides: Partial<JudgeSnapshot> = {}): JudgeSnapshot {
  return {
    class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'test', origin: 'llm', intent: 'decision',
    m10: { sufficiency: 'sufficient', grounds: { analyzed: ['all paths'], impacts: ['impact assessed'], missing: [] }, rationale: 'grounds sufficient' },
    urgency: { immediate: false, evidence: [] }, ...overrides,
  };
}
const m10 = (sufficiency: 'sufficient' | 'self_gather_required' | 'source_analysis_required' | 'value_tradeoff'): JudgeSnapshot['m10'] => ({
  sufficiency, grounds: { analyzed: ['analyzed path'], impacts: ['impact'], missing: ['specific source analysis'] },
  ...(sufficiency === 'value_tradeoff' ? { paths: [ { label: 'A', impact: 'keep current', grounds: ['grounds A'], recommended: true }, { label: 'B', impact: 'migrate', grounds: ['grounds B'] } ], recommendation: 'A for now; user decides' } : {}),
  rationale: 'M10 rationale: grounds are not yet sufficient',
});

test('M10 sufficient decisions stay on the normal authority path', () => {
  const j = judge();
  const a = route(claudePermission, baseFrame, now, undefined, j);
  assert.equal(a.disposition, 'accept');
  assert.equal(a.decision, undefined, 'route does not attach decision metadata; decideAllocation does');
  assert.equal(m10AllowsAutoSourceAction(j), true);
  const decided = decideAllocation({ request: claudePermission, frame: baseFrame, events: [], judged: j, now, modelReady: true });
  assert.equal(decided.allocation.disposition, 'accept');
  assert.equal(decided.allocation.decision?.m10Mode, 'sufficient');
  assert.equal(decided.allocation.decision?.requiresUserChoice, false);
});

test('M10 value_tradeoff is presented to the user with options, impacts, recommendation and grounds; never auto-acted or auto-returned', () => {
  const j = judge({ m10: m10('value_tradeoff') });
  assert.equal(m10AllowsAutoSourceAction(j), false);
  assert.equal(m10SourceReturnEligible(claudePermission, baseFrame, j), false);
  const grantedWork: Frame = { ...specificFrame, capabilityGrants: [{ id: 'm10.source_return', grantedBy: 'owner' }] };
  assert.equal(m10SourceReturnEligible(claudePermission, grantedWork, j), false, 'value_tradeoff is never auto-returned even when the Frame grants source return');
  const decided = decideAllocation({ request: claudePermission, frame: baseFrame, events: [], judged: j, now, modelReady: true });
  assert.equal(decided.allocation.disposition, 'accept');
  assert.equal(decided.allocation.decision?.m10Mode, 'value_tradeoff');
  assert.equal(decided.allocation.decision?.requiresUserChoice, true);
  const prepared = prepareRequest(claudePermission, decided.allocation, baseFrame);
  assert.match(prepared.content, /路径/);
  assert.match(prepared.content, /A — keep current/);
  assert.match(prepared.content, /B — migrate/);
  assert.match(prepared.content, /推荐/);
  assert.match(prepared.content, /由你确认/);
  assert.match(prepared.content, /M10 依据/);
  // The brief must not contradict the M10 paths it just listed.
  assert.match(prepared.content, /【已知依据】analyzed path \/ impact/);
  assert.match(prepared.content, /【选项】2 条/);
  assert.match(prepared.content, /【M10 缺失依据】specific source analysis/);
  assert.match(prepared.content, /【建议】在选项中拍板；对照依据取舍/);
  assert.equal(/【已知依据】未提供/.test(prepared.content), false);
  assert.equal(/【选项】未提供/.test(prepared.content), false);
  assert.equal(/先补依据/.test(prepared.content), false, 'advice must not ask to gather grounds that were already presented');
  // The production LLM Prepare prompt receives the same M10 assessment (runtime and direct both use these instructions).
  const llmPrompt = buildPreparePrompt(claudePermission, decided.allocation, baseFrame);
  assert.match(llmPrompt, /决策充分性 M10：value_tradeoff/);
  assert.match(llmPrompt, /A — keep current/);
  assert.match(llmPrompt, /B — migrate/);
  assert.match(llmPrompt, /M10 推荐（只是推荐；草稿必须写明由用户确认，不得代决）：A for now; user decides/);
  assert.match(llmPrompt, /specific source analysis/);
  assert.match(llmPrompt, /草稿必须与此 M10 判定一致/);
});

test('M10 self_gather_required does not auto source-return or auto-act', () => {
  const j = judge({ m10: m10('self_gather_required') });
  assert.equal(m10AllowsAutoSourceAction(j), false);
  assert.equal(m10SourceReturnEligible(claudePermission, baseFrame, j), false);
  const a = route(claudePermission, baseFrame, now, undefined, j);
  assert.notEqual(a.disposition, 'return');
  assert.equal(a.disposition, 'accept');
});

test('M10 source_analysis_required returns only with a capability grant and capable in-band source channels', () => {
  const j = judge({ m10: m10('source_analysis_required') });
  assert.equal(m10AllowsAutoSourceAction(j), false);
  assert.equal(sourceM10FeedbackCapable(claudePermission), true);
  assert.equal(sourceM10FeedbackCapable(dshApproval), true);
  assert.equal(sourceM10FeedbackCapable(dshApprovalOld), false, 'old DSH plugin without capability is not auto-returned');
  assert.equal(sourceM10FeedbackCapable(dshQuestion), false, 'DSH questions have no return-with-feedback channel');
  assert.equal(sourceM10FeedbackCapable(dshTurn), false, 'idle turn_end requires waking a new turn, outside authority');
  const returned = route(claudePermission, baseFrame, now, undefined, j);
  assert.equal(returned.disposition, 'return');
  assert.match(returned.reason, /m10: source analysis required/);
  assert.equal(returned.visibility, 'absorbed');
  assert.equal(route(dshApproval, baseFrame, now, undefined, j).disposition, 'return');
  for (const request of [dshApprovalOld, dshQuestion, dshTurn]) {
    assert.equal(route(request, baseFrame, now, undefined, j).disposition, 'accept', request.id + ' is presented, not silently returned');
  }
  assert.equal(route(claudePermission, specificFrame, now, undefined, j).disposition, 'accept', 'Frames without the grant keep their authority boundary');
  const specificGranted: Frame = { ...specificFrame, capabilityGrants: [{ id: 'm10.source_return', grantedBy: 'owner' }] };
  assert.equal(route(claudePermission, specificGranted, now, undefined, j).disposition, 'return', 'explicit grant enables the capable approval channel');
  assert.equal(route(dshApproval, specificGranted, now, undefined, j).disposition, 'return');
  for (const request of [dshApprovalOld, dshQuestion, dshTurn]) {
    assert.equal(route(request, specificGranted, now, undefined, j).disposition, 'accept', request.id + ' granted Frame still needs a capable channel');
  }
});

test('M10 source-return resolver separates semantic/evidence, channel and grant blockers', () => {
  const jSource = judge({ m10: m10('source_analysis_required') });
  const grantedWork: Frame = { ...specificFrame, capabilityGrants: [{ id: 'm10.source_return', grantedBy: 'owner', evidenceRefs: ['frame-edit'] }] };
  const general = resolveM10SourceReturn(claudePermission, baseFrame, jSource);
  assert.equal(general.eligible, true);
  assert.deepEqual(general.blockedReasons, []);
  assert.equal(general.semanticEligible, true);
  assert.equal(general.evidenceComplete, true);
  assert.equal(general.channelCapable, true);
  assert.equal(general.grant.granted, true);
  assert.equal(general.grant.source, 'preset_default');
  assert.equal(general.grant.reason, 'preset_default');
  assert.equal(general.grant.grant?.grantedBy, 'preset:general');

  const noGrant = resolveM10SourceReturn(claudePermission, specificFrame, jSource);
  assert.equal(noGrant.eligible, false);
  assert.deepEqual(noGrant.blockedReasons, ['no_grant']);
  assert.equal(noGrant.semanticEligible, true, 'work Frame still receives the same A_hozo M10 assessment');
  assert.equal(noGrant.grant.granted, false);
  assert.equal(noGrant.grant.reason, 'no_grant');

  const granted = resolveM10SourceReturn(claudePermission, grantedWork, jSource);
  assert.equal(granted.eligible, true);
  assert.equal(granted.grant.granted, true);
  assert.equal(granted.grant.source, 'frame');
  assert.equal(granted.grant.reason, 'granted');
  assert.deepEqual(granted.grant.grant?.evidenceRefs, ['frame-edit']);

  const idleTurn = resolveM10SourceReturn(dshTurn, grantedWork, jSource);
  assert.equal(idleTurn.eligible, false);
  assert.equal(idleTurn.semanticEligible, true, 'DSH turn_end still receives the M10 semantic assessment');
  assert.deepEqual(idleTurn.blockedReasons, ['channel_incapable']);
  assert.equal(idleTurn.channelCapable, false);
  const bothBlocked = resolveM10SourceReturn(dshTurn, specificFrame, jSource);
  assert.deepEqual(bothBlocked.blockedReasons, ['channel_incapable', 'no_grant']);

  const valueTradeoff = resolveM10SourceReturn(claudePermission, grantedWork, judge({ m10: m10('value_tradeoff') }));
  assert.deepEqual(valueTradeoff.blockedReasons, ['not_source_analysis_required']);
  assert.equal(valueTradeoff.eligible, false);
  const selfGather = resolveM10SourceReturn(claudePermission, baseFrame, judge({ m10: m10('self_gather_required') }));
  assert.deepEqual(selfGather.blockedReasons, ['not_source_analysis_required']);
  const insufficient = resolveM10SourceReturn(claudePermission, grantedWork, judge({ m10: { sufficiency: 'source_analysis_required', grounds: { analyzed: ['a'], impacts: [], missing: ['needs source measurements'] }, rationale: 'x' } }));
  assert.deepEqual(insufficient.blockedReasons, ['evidence_incomplete']);
  const noMissing = resolveM10SourceReturn(claudePermission, grantedWork, judge({ m10: { sufficiency: 'source_analysis_required', grounds: { analyzed: ['a'], impacts: ['b'], missing: [' '] }, rationale: 'x' } }));
  assert.deepEqual(noMissing.blockedReasons, ['evidence_incomplete']);
  const untrusted = resolveM10SourceReturn(claudePermission, baseFrame, { ...jSource, origin: 'rule' });
  assert.deepEqual(untrusted.blockedReasons, ['untrusted_judge']);
  assert.equal(untrusted.semanticEligible, false);
  assert.equal(untrusted.granted, true);
});

test('M10 assessment and self-gather apply to every Frame; DSH turn_end stays decision/M10 capable', () => {
  const jSource = judge({ m10: m10('source_analysis_required') });
  const grantedWork: Frame = { ...specificFrame, capabilityGrants: [{ id: 'm10.source_return', grantedBy: 'owner' }] };
  for (const targetFrame of [baseFrame, specificFrame, grantedWork]) {
    assert.equal(m10ModeFor(jSource), 'source_analysis_required');
    assert.equal(m10ModeFor(judge({ m10: m10('self_gather_required') })), 'self_gather_required');
    const decided = decideAllocation({ request: dshTurn, frame: targetFrame, events: [], judged: jSource, now, modelReady: true });
    assert.equal(decided.allocation.decision?.m10Mode, 'source_analysis_required', 'A_hozo M10 assessment is not gated by Frame preset/grant');
    assert.equal(decided.allocation.decision?.requiresUserChoice, true);
  }
  const turn = resolveM10SourceReturn(dshTurn, grantedWork, jSource);
  assert.equal(turn.semanticEligible, true);
  assert.deepEqual(turn.blockedReasons, ['channel_incapable'], 'only the automatic side effect is unavailable for an idle turn_end');
  assert.equal(route(dshTurn, grantedWork, now, undefined, jSource).disposition, 'accept', 'turn_end is presented, never auto-returned');
  const selfGather = judge({ m10: m10('self_gather_required') });
  assert.equal(route(claudePermission, specificFrame, now, undefined, selfGather).disposition, 'accept');
  assert.equal(decideAllocation({ request: claudePermission, frame: specificFrame, events: [], judged: selfGather, now, modelReady: true }).allocation.decision?.m10Mode, 'self_gather_required');
});

test('M10 source feedback text is bounded, includes methodology and missing grounds, and never allows the action', () => {
  const text = renderM10SourceReturn(claudePermission, m10('source_analysis_required')!);
  assert.match(text, /M10 decision-sufficiency check/);
  assert.match(text, /Methodology/);
  assert.match(text, /Missing grounds: specific source analysis/);
  assert.match(text, /Do not execute the requested action/);
  assert.equal(/allowed-once|allow_once/.test(text), false);
  assert.ok(text.length <= 1400);
});

test('status sync becomes a local no-attention record only with existing low-risk authority', () => {
  const j = judge({ class: 'signal', kind: 'status', intent: 'status_sync', m10: undefined, form: 'batch' });
  const decided = decideAllocation({ request: { ...dshTurn, id: 'status-1', class: 'signal', kind: 'status', provenance: 'agent_output', sourceRef: { sessionId: 's1', reasonKind: 'completed' } }, frame: baseFrame, events: [], judged: j, now, modelReady: true });
  assert.equal(decided.allocation.disposition, 'accept');
  assert.equal(decided.allocation.visibility, 'absorbed');
  assert.equal(decided.allocation.reason, 'status sync: local record');
  assert.equal(decided.allocation.decision?.m10Mode, 'not_applicable');
  assert.equal(m10AllowsAutoSourceAction(j), false);
  const noAutonomy: Frame = { ...baseFrame, autonomy: { level: 0 } };
  const noAuth = route({ ...dshTurn, id: 'status-2', class: 'signal', kind: 'status' }, noAutonomy, now, undefined, j);
  assert.notEqual(noAuth.reason, 'status sync: local record', 'without low-risk authority a status report is not silently dismissed');
});

test('urgent requires trusted A_hozo evidence; deadline/source wait/deadline proximity alone is not urgent', () => {
  const deadline = new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  const plain = route({ ...claudePermission, deadline, irreversible: true }, baseFrame, now);
  assert.equal(plain.urgent, undefined);
  const j = judge({ urgency: { immediate: true, evidence: ['具体危害：支付中断持续'] } });
  assert.deepEqual(evidenceBackedUrgent(j), ['具体危害：支付中断持续']);
  const a = route({ ...claudePermission, deadline }, { ...baseFrame, quiet: [{ start: '00:00', end: '23:59', days: ['all'] }] }, now, undefined, j);
  assert.equal(a.urgent, true);
  assert.equal(a.form, 'now');
  assert.deepEqual(a.urgentBasis, ['具体危害：支付中断持续']);
  const rule = { ...j, origin: 'rule' as const };
  assert.equal(evidenceBackedUrgent(rule), undefined, 'rule snapshots cannot invent urgent');
  const noEvidence = judge({ urgency: { immediate: true, evidence: [] } });
  assert.equal(evidenceBackedUrgent(noEvidence), undefined);
});

test('self-gather augments only local ledger/source facts and keeps them auditable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-m10-gather-'));
  try {
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.appendAll([
    { kind: 'request_received', at: '2026-12-15T00:00:00Z', request: { ...claudePermission, id: 'prior-1', summary: 'prior related request' } },
    { kind: 'allocation', at: '2026-12-15T00:01:00Z', allocation: { requestIds: ['prior-1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'batch', priority: 2, visibility: 'listed', mergedFrom: [], priorRefs: [], reason: 'judge batch', decidedAt: '2026-12-15T00:01:00Z' } },
  ]);
  const augmented = augmentRequestWithGatheredGrounds({ ...claudePermission, grounds: { analyzed: ['user supplied'], impacts: [], options: 1 } }, ledger.all());
  assert.ok(augmented.gathered.some(f => f.includes('prior-1')));
  assert.ok(augmented.gathered.some(f => f.includes('sourceRef.toolName=Bash')));
  assert.ok(augmented.request.grounds?.analyzed?.includes('user supplied'));
  assert.ok(augmented.request.grounds?.analyzed?.some(x => x.startsWith('[Hozo gathered]')));
  assert.ok(augmented.gathered.length <= 8);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Judge schema accepts M10/intent/urgency and prompt requires the M10 sufficiency axiom', () => {
  const parsed = parseJudge(JSON.stringify({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'ok', intent: 'decision', m10: { sufficiency: 'value_tradeoff', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, paths: [{ label: 'A', impact: 'x', grounds: ['g'], recommended: true }, { label: 'B', impact: 'y', grounds: ['h'] }], recommendation: 'A', rationale: 'two paths' }, urgency: { immediate: false, evidence: [] } }));
  assert.equal(parsed.intent, 'decision');
  assert.equal(parsed.m10?.sufficiency, 'value_tradeoff');
  assert.equal(parsed.m10?.paths?.length, 2);
  assert.equal(parsed.urgency?.immediate, false);
  assert.throws(() => parseJudge(JSON.stringify({ ...parsed, m10: { sufficiency: 'bogus' } })), /invalid/);
  // Incomplete M10 verdicts are rejected instead of silently degrading into an unactionable brief.
  assert.throws(() => parseJudge(JSON.stringify({ ...parsed, m10: { sufficiency: 'value_tradeoff', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'x' } })), /value_tradeoff requires at least two/);
  assert.throws(() => parseJudge(JSON.stringify({ ...parsed, m10: { sufficiency: 'value_tradeoff', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, paths: [{ label: 'A', impact: 'x', grounds: ['g'] }, { label: 'B', impact: 'y', grounds: ['h'] }], rationale: 'x' } })), /value_tradeoff requires a recommendation/);
  assert.throws(() => parseJudge(JSON.stringify({ ...parsed, m10: { sufficiency: 'source_analysis_required', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'x' } })), /source_analysis_required requires/);
  assert.throws(() => parseJudge(JSON.stringify({ ...parsed, m10: { sufficiency: 'self_gather_required', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'x' } })), /self_gather_required requires gather.need/);
  assert.throws(() => parseJudge(JSON.stringify({ ...parsed, m10: { sufficiency: 'sufficient', grounds: { analyzed: [], impacts: ['b'], missing: [] }, rationale: 'x' } })), /sufficient requires analyzed paths/);
  assert.throws(() => parseJudge(JSON.stringify({ ...parsed, m10: { sufficiency: 'sufficient', grounds: { analyzed: ['a'], impacts: ['b'], missing: ['critical missing source analysis'] }, rationale: 'x' } })), /sufficient cannot list missing grounds/);
  assert.throws(() => parseJudge(JSON.stringify({ ...parsed, m10: { sufficiency: 'source_analysis_required', grounds: { analyzed: ['a'], impacts: [], missing: ['needs source measurements'] }, rationale: 'x' } })), /source_analysis_required requires assessed impacts/);
  for (const intent of ['decision', 'goal_blocked', 'stalled_task']) {
    assert.throws(() => parseJudge(JSON.stringify({ ...parsed, intent, m10: undefined })), /decision-like verdicts require an M10 assessment/, intent + ' must carry M10');
  }
  // intent is mandatory for every new judge verdict, even when M10 is present.
  assert.throws(() => parseJudge(JSON.stringify({ ...parsed, intent: undefined })), /invalid/);
  // Omitting intent must not bypass M10 when class/kind still describe a decision.
  assert.throws(() => parseJudge(JSON.stringify({ class: 'outcome', priority: 1, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'late outcome' })), /invalid/);
  // A non-decision intent cannot launder a decision-shaped verdict into omitting M10.
  assert.throws(() => parseJudge(JSON.stringify({ ...parsed, intent: 'outcome_report', kind: 'decision', m10: undefined })), /decision-like verdicts require an M10 assessment/);
  assert.throws(() => parseJudge(JSON.stringify({ ...parsed, intent: 'status_sync', class: 'decide', m10: undefined })), /decision-like verdicts require an M10 assessment/);
  // Real model format deviation: scalar strings where arrays are required are normalized before strict validation.
  const coerced = parseJudge(JSON.stringify({ ...parsed, urgency: { immediate: false, evidence: 'not urgent' }, m10: { ...parsed.m10, grounds: { analyzed: 'a', impacts: 'b', missing: [] }, paths: parsed.m10!.paths!.map((p: any, i: number) => ({ ...p, grounds: 'g' + i })) } }));
  assert.deepEqual(coerced.urgency?.evidence, ['not urgent']);
  assert.deepEqual(coerced.m10?.paths?.[0].grounds, ['g0']);
  assert.equal(coerced.m10?.sufficiency, 'value_tradeoff');
  const prompt = buildJudgePrompt(claudePermission, baseFrame);
  assert.match(prompt, /M10/);
  assert.match(prompt, /sufficient/);
  assert.match(prompt, /value_tradeoff/);
  assert.match(prompt, /urgency/);
  assert.match(prompt, /status_sync/);
});

test('stalled tasks and contradictory M10 verdicts never fall into local no-attention records', () => {
  const req = { ...dshTurn, id: 'stalled-1', class: 'decide' as const, priority: 2, kind: 'decision' as const };
  const stalled = judge({ intent: 'stalled_task', class: 'decide', kind: 'decision', m10: m10('value_tradeoff') });
  const decided = decideAllocation({ request: req, frame: baseFrame, events: [], judged: stalled, now, modelReady: true });
  assert.notEqual(decided.allocation.reason, 'status sync: local record');
  assert.notEqual(decided.allocation.visibility, 'absorbed');
  assert.equal(decided.allocation.decision?.requiresUserChoice, true);
  const stalledNoM10 = judge({ intent: 'stalled_task', class: 'decide', kind: 'decision', m10: undefined });
  const noM10 = decideAllocation({ request: req, frame: baseFrame, events: [], judged: stalledNoM10, now, modelReady: true });
  assert.notEqual(noM10.allocation.reason, 'status sync: local record');
  assert.notEqual(noM10.allocation.visibility, 'absorbed');
  const outcomeReq = { ...claudePermission, id: 'outcome-choice', class: 'outcome' as const, kind: 'status' as const };
  const outcomeJudged = judge({ class: 'outcome', kind: 'status', intent: 'outcome_report', m10: m10('value_tradeoff') });
  const outcomeDecided = decideAllocation({ request: outcomeReq, frame: baseFrame, events: [], judged: outcomeJudged, now, modelReady: true });
  assert.notEqual(outcomeDecided.allocation.visibility, 'absorbed', 'a value-tradeoff M10 blocks outcome no-attention handling');
  assert.equal(outcomeDecided.allocation.decision?.requiresUserChoice, true);
  const outcomeBlocked = { ...claudePermission, id: 'outcome-stalled', class: 'outcome' as const, kind: 'decision' as const };
  const outcomeStalled = decideAllocation({ request: outcomeBlocked, frame: baseFrame, events: [], judged: judge({ class: 'outcome', kind: 'decision', intent: 'stalled_task', m10: undefined }), now, modelReady: true });
  assert.notEqual(outcomeStalled.allocation.visibility, 'absorbed', 'a decision-shaped class-outcome verdict is not absorbed even without M10');
  assert.notEqual(outcomeStalled.allocation.reason, 'status sync: local record');
  const outcomeContradiction = decideAllocation({ request: outcomeBlocked, frame: baseFrame, events: [], judged: judge({ class: 'outcome', kind: 'decision', intent: 'outcome_report', m10: undefined }), now, modelReady: true });
  assert.notEqual(outcomeContradiction.allocation.visibility, 'absorbed', 'kind=decision blocks the outcome no-attention branch even with a non-decision intent');
  // Defense in depth for direct snapshots: contradictory sufficient or incomplete source-return verdicts grant nothing.
  const contradictory = judge({ m10: { sufficiency: 'sufficient', grounds: { analyzed: ['a'], impacts: ['b'], missing: ['critical missing source analysis'] }, rationale: 'x' } });
  assert.equal(m10AllowsAutoSourceAction(contradictory), false);
  const noImpacts = judge({ m10: { sufficiency: 'source_analysis_required', grounds: { analyzed: ['a'], impacts: [], missing: ['needs source measurements'] }, rationale: 'x' } });
  assert.equal(m10SourceReturnEligible(claudePermission, baseFrame, noImpacts), false);
  assert.equal(m10AllowsAutoSourceAction(judge({ m10: { sufficiency: 'sufficient', grounds: { analyzed: [], impacts: ['b'], missing: [] }, rationale: 'x' } })), false);
});

test('decision-shaped verdicts with a non-decision intent still drive M10 helpers', () => {
  const source = judge({ intent: 'status_sync', class: 'decide', kind: 'decision', m10: m10('source_analysis_required') });
  assert.equal(isDecisionShaped(source), true);
  assert.equal(m10ModeFor(source), 'source_analysis_required');
  assert.equal(m10SourceReturnEligible(claudePermission, baseFrame, source), true, 'source return follows M10 assessment even when intent says status_sync');
  const sufficient = judge({ intent: 'status_sync', class: 'decide', kind: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'ok' } });
  assert.equal(m10ModeFor(sufficient), 'sufficient');
  assert.equal(m10AllowsAutoSourceAction(sufficient), true, 'sufficient grounds on a decision-shaped verdict keep existing authority');
  assert.equal(m10SourceReturnEligible(claudePermission, baseFrame, judge({ intent: 'status_sync', class: 'outcome', kind: 'status', m10: m10('source_analysis_required') })), true, 'an explicit M10 assessment drives the mode regardless of the intent label');
});

test('M10 source feedback keeps methodology, missing grounds, impacts and do-not-execute even with long missing lists', () => {
  const longM10 = { sufficiency: 'source_analysis_required', grounds: { analyzed: ['a'], impacts: ['REQUIRED IMPACT SENTINEL'], missing: Array.from({ length: 8 }, (_, i) => 'missing' + i + ' ' + 'x'.repeat(280)) }, rationale: 'why' };
  const parsed = parseJudge(JSON.stringify({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'ok', intent: 'decision', m10: longM10, urgency: { immediate: false, evidence: [] } }));
  assert.equal(parsed.m10?.grounds.missing.length, 8, 'schema-valid long missing list');
  const judged = judge({ m10: parsed.m10 });
  assert.equal(m10SourceReturnEligible(claudePermission, baseFrame, judged), true);
  const text = renderM10SourceReturn(claudePermission, parsed.m10!);
  assert.ok(text.length <= 1400, 'bounded to 1400 chars');
  assert.match(text, /Methodology/);
  assert.match(text, /Missing grounds: missing0/);
  assert.match(text, /Impacts assessed: REQUIRED IMPACT SENTINEL/);
  assert.match(text, /Do not execute the requested action/);
});

test('claimAssessment is presentation/audit only: router, M10 return, auto-action and urgency gates ignore it', () => {
  const claims = [
    { asserted: 'completed' as const, basis: 'source_assertion' as const, evidenceRefs: ['request.summary'], note: 'source only' },
    { asserted: 'completed' as const, basis: 'context_evidence' as const, evidenceRefs: ['测试通过'] },
    { asserted: 'partial' as const, basis: 'contradicted' as const, evidenceRefs: ['测试失败'], note: 'context conflicts' },
    { asserted: 'failed' as const, basis: 'source_assertion' as const },
    { asserted: 'status_only' as const, basis: 'source_assertion' as const },
  ];
  const grantedFrame: Frame = { ...specificFrame, capabilityGrants: [{ id: 'm10.source_return', grantedBy: 'owner' }] };
  const turnDone: AttentionRequest = { id: 'dsh:s1:turn_end:42', source: 'dsh', summary: '已完成并测试通过', class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { sessionId: 's1', reasonKind: 'completed' } };
  const cases: Array<[string, AttentionRequest, Frame, JudgeSnapshot]> = [
    ['sufficient decision', claudePermission, grantedFrame, judge()],
    ['M10 source return', claudePermission, grantedFrame, judge({ m10: m10('source_analysis_required') })],
    ['value tradeoff', claudePermission, grantedFrame, judge({ m10: m10('value_tradeoff') })],
    ['urgent evidence', { ...dshTurn, class: 'deadline', priority: 3 }, baseFrame, judge({ class: 'deadline', priority: 3, urgency: { immediate: true, evidence: ['payment outage'] } })],
    ['declared turn_end', turnDone, baseFrame, judge({ class: 'outcome', kind: 'status', priority: 1, intent: 'outcome_report', m10: undefined, urgency: { immediate: false, evidence: [] } })],
  ];
  for (const [name, request, frame, base] of cases) {
    for (const claimAssessment of claims) {
      const withClaim: JudgeSnapshot = { ...base, claimAssessment };
      assert.deepEqual(route(request, frame, now, undefined, withClaim), route(request, frame, now, undefined, base), name + ' route unchanged by ' + claimAssessment.basis);
      assert.equal(m10AllowsAutoSourceAction(withClaim), m10AllowsAutoSourceAction(base), name + ' auto source action unchanged');
      assert.deepEqual(resolveM10SourceReturn(request, frame, withClaim), resolveM10SourceReturn(request, frame, base), name + ' M10 source return unchanged');
      assert.deepEqual(evidenceBackedUrgent(withClaim), evidenceBackedUrgent(base), name + ' urgency unchanged');
    }
  }
  const contradicted: JudgeSnapshot = { ...judge({ class: 'outcome', kind: 'status', priority: 1, intent: 'outcome_report', m10: undefined }), claimAssessment: claims[2] };
  const routed = route(turnDone, baseFrame, now, undefined, contradicted);
  assert.equal((routed as any).receipt, undefined, 'a contradicted completion claim never produces a receipt');
  assert.equal((routed as any).verified, undefined, 'a claim assessment never marks a delivery verified');
});
