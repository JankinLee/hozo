import { useReadyTestModel } from './test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from './ledger.js';
import { ingestRequest } from './ingest.js';
import { decideAllocation } from './autonomy-decision.js';
import { normalizeClaudeHook } from './integrations/claude.js';
import { normalizeDshEvent } from './integrations/dsh.js';
import { readCodex } from './adapters/codex.js';
import { readJsonArray, type GenericConfig } from './adapters/generic.js';
import { startAttentionDaemon } from './daemon.js';
import { surfacePayload } from './ui-read-model.js';
import type { AttentionRequest, Frame, JudgeSnapshot } from './core/types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [],
  outOfScope: ['纯通知'], never: ['未 @ 我 的群消息'], notManaged: [],
  windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep' }], priorityRules: [],
  raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-04', 'P-ATTN-06'] }, autonomy: { level: 2 },
};

const OWNER_ASK = 'Goal blocked —— 等待 owner 最终验收。请确认接受或退回。';
const OUTCOME_JUDGE: JudgeSnapshot = {
  class: 'outcome', priority: 1, kind: 'status',
  v: { disagreement: 0.1, monitor: 0.5, option: 0.1, risk: 0.1 }, form: 'defer', rationale: 'llm says plain outcome',
};

function ledgerFor(name: string): Ledger {
  return new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-outcome-policy-' + name + '-')), 'ledger.jsonl'));
}

function assertConservativeAccept(result: Awaited<ReturnType<typeof ingestRequest>>, label: string): void {
  assert.equal(result.kind, 'ingested', label);
  if (result.kind !== 'ingested') return;
  assert.equal(result.request.class, 'outcome', label + ': source class is not deterministically rewritten');
  assert.equal(result.allocation.disposition, 'accept', label + ': no unjudged outcome auto-absorb');
  assert.equal(result.allocation.visibility, 'surfaced', label);
  assert.equal(result.allocation.reason, 'outcome unjudged: present for human', label);
  assert.equal(result.allocation.autonomy, undefined, label + ': low_risk_decide not exercised');
}

test('no LLM judge: Claude Stop and DSH turn_end outcomes are accepted for the human (not absorbed)', async () => {
  const claude = normalizeClaudeHook({ hook_event_name: 'Stop', session_id: 's1', last_assistant_message: OWNER_ASK });
  assert.equal(claude?.class, 'outcome');
  assert.equal(claude?.provenance, 'agent_output');
  assertConservativeAccept(await ingestRequest(claude!, frame, ledgerFor('claude')), 'Claude Stop');

  const dsh = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 3, reason: { kind: 'completed' }, text: OWNER_ASK });
  assert.equal(dsh?.class, 'outcome');
  assertConservativeAccept(await ingestRequest(dsh!, frame, ledgerFor('dsh')), 'DSH turn_end');
});

test('no LLM judge: Codex and generic completed outcomes are accepted for the human (not absorbed)', async () => {
  const codexDir = mkdtempSync(join(tmpdir(), 'hozo-outcome-codex-'));
  writeFileSync(join(codexDir, 'rollout.jsonl'), [
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: '完成后请确认。' } }),
  ].join('\n') + '\n');
  const codex = readCodex(codexDir, {}, { backfill: true }).requests[0];
  assert.equal(codex.class, 'outcome');
  assertConservativeAccept(await ingestRequest(codex, frame, ledgerFor('codex')), 'Codex task_complete');

  const genericFile = join(mkdtempSync(join(tmpdir(), 'hozo-outcome-generic-')), 'items.json');
  writeFileSync(genericFile, JSON.stringify([{ dispatchId: 'd1', objective: 'Let me know if you have any questions.', status: 'completed', lastAttemptAt: 't1' }]));
  const cfg: GenericConfig = { adapter: 'json_array', key: 'dispatchId', fields: { summary: 'objective', status: 'status' } };
  const generic = readJsonArray('demo', genericFile, cfg, { items: {}, lines: {} }, { backfill: true }).requests[0];
  assert.equal(generic.class, 'outcome');
  assertConservativeAccept(await ingestRequest(generic, frame, ledgerFor('generic')), 'generic completed');
});

test('trusted LLM outcome verdict authorizes low_risk_decide absorb', () => {
  const request: AttentionRequest = { id: 'j1', source: 'claude', summary: OWNER_ASK, class: 'outcome', priority: 1, kind: 'status' };
  const now = new Date('2026-12-17T13:33:00.000Z');
  const trusted = decideAllocation({ request, frame, events: [], now, judged: OUTCOME_JUDGE });
  assert.equal(trusted.allocation.disposition, 'absorb');
  assert.equal(trusted.allocation.reason, 'outcome absorbed');
  assert.equal(trusted.allocation.autonomy?.capability, 'low_risk_decide');
  assert.equal(trusted.allocation.autonomy?.allowed, true);
  assert.equal(trusted.allocation.release, 'n/a');
  assert.equal(trusted.allocation.visibility, 'absorbed');
});

test('rule-origin judgment cannot authorize low_risk_decide outcome absorb', () => {
  const request: AttentionRequest = { id: 'j1b', source: 'claude', summary: OWNER_ASK, class: 'outcome', priority: 1, kind: 'status' };
  const now = new Date('2026-12-17T13:33:00.000Z');
  const ruled = decideAllocation({ request, frame, events: [], now, judged: { ...OUTCOME_JUDGE, origin: 'rule' } });
  assert.equal(ruled.allocation.disposition, 'accept');
  assert.equal(ruled.allocation.reason, 'outcome unjudged: present for human');
  assert.equal(ruled.allocation.visibility, 'surfaced');
});

test('judge option without a model is a rule-origin snapshot and cannot auto-absorb an outcome', async () => {
  const request: AttentionRequest = { id: 'j2', source: 'claude', summary: OWNER_ASK, class: 'outcome', priority: 1, kind: 'status' };
  const ledger = ledgerFor('rule-judge');
  const result = await ingestRequest(request, frame, ledger, { judge: true });
  assert.equal(result.kind, 'ingested');
  if (result.kind !== 'ingested') return;
  assert.equal(result.allocation.disposition, 'accept');
  assert.equal(result.allocation.reason, 'outcome unjudged: present for human');
  const judgeEvent = ledger.all().find((e): e is Extract<typeof e, { kind: 'judge' }> => e.kind === 'judge');
  assert.equal(judgeEvent?.judged.origin, 'rule');
  assert.equal(judgeEvent?.judged.class, 'outcome');
});

test('Claude Stop outcome stays accept for the human when the configured LLM judge throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-outcome-judgefail-'));
  const framePath = join(dir, 'frame.md'), ledgerPath = join(dir, 'ledger.jsonl'), sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, [
    '# frame', '', '```yaml', 'domain: work', 'version: 1', 'status: active', 'todo: []', 'never: ["never-match"]',
    'goal:', '  - { id: g1, text: "goal", doneWhen: "done" }', 'outOfScope: []',
    'windows:', '  - { id: w1, start: "09:30", end: "11:00", depth: deep }', 'priorityRules: []',
    'budget: { deepPerDay: 6, glancePerDay: 20, interruptionsPerHour: 3 }',
    'policies: [P-ATTN-02, P-ATTN-03, P-ATTN-04, P-ATTN-06]', 'autonomy: { level: 2 }', '```', '',
  ].join('\n'));
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n');
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true },
    judgeFn: async () => { throw new Error('judge network failure'); },
  });
  try {
    const res = await fetch(daemon.handle.url, {
      method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ hook_event_name: 'Stop', session_id: 'claude-stop-fail', last_assistant_message: OWNER_ASK }),
    });
    assert.equal(res.status, 200);
    let events: ReturnType<Ledger['all']> = [];
    for (let i = 0; i < 120; i++) { events = new Ledger(ledgerPath).all(); if (events.some(e => e.kind === 'allocation')) break; await new Promise(r => setTimeout(r, 25)); }
    await new Promise(r => setTimeout(r, 150));
    events = new Ledger(ledgerPath).all();
    const allocations = events.filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation');
    assert.equal(allocations.length, 1, 'judge failure leaves the initial allocation, no judge reallocation');
    assert.equal(allocations[0].allocation.disposition, 'accept');
    assert.equal(allocations[0].allocation.reason, 'outcome unjudged: present for human');
    assert.equal(events.filter(e => e.kind === 'judge').length, 0);
    const surface = surfacePayload(new Ledger(ledgerPath), undefined, new Date());
    assert.equal(surface.groups.flatMap((g: any) => g.items).some((i: any) => i.bucket === 'handled'), false);
  } finally {
    await daemon.close();
  }
});
