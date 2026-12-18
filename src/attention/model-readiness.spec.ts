import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { ATTN_UNAVAILABLE_REASON, attentionModelReadiness } from './model-readiness.js';
import { decideAllocation } from './autonomy-decision.js';
import { autonomyAllows, autonomyAudit, describeAutonomy, describeCapabilities } from './core/autonomy.js';
import { findBoundedActGrant } from './core/bounded-act.js';
import { ingestRequest } from './ingest.js';
import { Ledger } from './ledger.js';
import { writeFrame } from './bootstrap.js';
import { loadFrame } from './frame.js';
import { surfacePayload } from './ui-read-model.js';
import { startUiServer } from './ui.js';
import type { AttentionRequest, Frame, JudgeSnapshot } from './core/types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [],
  outOfScope: ['纯通知'], never: ['never-match'], notManaged: [],
  windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep' }],
  priorityRules: [{ class: 'signal', minPriority: 3 }], quiet: [{ start: '00:00', end: '23:59', days: ['all'] }],
  budget: { deepPerDay: 0, glancePerDay: 0, interruptionsPerHour: 0 },
  raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-04', 'P-ATTN-06'] }, autonomy: { level: 3, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once' }] },
};
const outcomeJudge: JudgeSnapshot = {
  class: 'outcome', priority: 1, kind: 'status', v: { disagreement: 0.1, monitor: 0.5, option: 0.1, risk: 0.1 }, form: 'defer', rationale: 'llm outcome',
};

const readyConfig = { model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } };
const judgeMissing = { ...readyConfig, attention: { judge: { provider: 'mock', name: 'mock-model' } } };
const prepareMissing = { ...readyConfig, attention: { prepare: { provider: 'mock', name: 'mock-model' } } };
const bothMock = { model: { provider: 'mock', name: 'mock-model' } };
const keyMissing = { model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: '' } };
const whitespaceKey = { model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: '   ' } };

function withConfig<T>(cfg: unknown, fn: () => T | Promise<T>): T | Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-readiness-cfg-'));
  const path = join(dir, 'hozo.config.json');
  writeFileSync(path, JSON.stringify(cfg));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevKey = process.env.DEEPSEEK_API_KEY;
  const prevOpenai = process.env.OPENAI_API_KEY;
  const prevDash = process.env.DASHSCOPE_API_KEY;
  process.env.HOZO_CONFIG = path;
  delete process.env.DEEPSEEK_API_KEY; delete process.env.OPENAI_API_KEY; delete process.env.DASHSCOPE_API_KEY;
  const restore = () => {
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = prevKey;
    if (prevOpenai === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevOpenai;
    if (prevDash === undefined) delete process.env.DASHSCOPE_API_KEY; else process.env.DASHSCOPE_API_KEY = prevDash;
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<T>).then === 'function') return (out as Promise<T>).finally(restore);
    restore();
    return out;
  } catch (error) { restore(); throw error; }
}

test('model readiness: both real configured models required; mock / missing key / missing stage => not ready', () => {
  withConfig(readyConfig, () => {
    const r = attentionModelReadiness();
    assert.equal(r.ready, true);
    assert.equal(r.judge.ready, true); assert.equal(r.prepare.ready, true);
    assert.equal(r.judge.provider, 'deepseek'); assert.equal(r.prepare.provider, 'deepseek');
  });
  withConfig(judgeMissing, () => {
    const r = attentionModelReadiness();
    assert.equal(r.ready, false); assert.equal(r.judge.ready, false); assert.equal(r.prepare.ready, true);
    assert.match(String(r.judge.reason), /mock/i);
    assert.equal(r.reason, ATTN_UNAVAILABLE_REASON);
  });
  withConfig(prepareMissing, () => {
    const r = attentionModelReadiness();
    assert.equal(r.ready, false); assert.equal(r.judge.ready, true); assert.equal(r.prepare.ready, false);
    assert.match(String(r.prepare.reason), /mock/i);
  });
  withConfig(bothMock, () => {
    const r = attentionModelReadiness();
    assert.equal(r.ready, false); assert.equal(r.judge.ready, false); assert.equal(r.prepare.ready, false);
  });
  withConfig(keyMissing, () => {
    const r = attentionModelReadiness();
    assert.equal(r.ready, false);
    assert.equal(r.judge.ready, false); assert.equal(r.prepare.ready, false);
    assert.match(String(r.judge.reason), /API key/i);
  });
  withConfig(whitespaceKey, () => {
    const r = attentionModelReadiness();
    assert.equal(r.ready, false, 'whitespace-only API key is not a configured key');
    assert.equal(r.judge.ready, false); assert.equal(r.prepare.ready, false);
    assert.match(String(r.judge.reason), /API key/i);
  });
});

test('unready A_attn: all capabilities off; every request accepted/now/surfaced without autonomy or deterministic cuts', () => {
  const base = { id: 'x1', source: 'test', summary: 'plain', class: 'signal' as const, priority: 1 };
  const cases: Array<{ name: string; request: AttentionRequest; judged?: JudgeSnapshot }> = [
    { name: 'never boundary', request: { ...base, id: 'never-1', summary: 'never-match' } },
    { name: 'outOfScope self-heal', request: { ...base, id: 'oos-1', summary: '纯通知' } },
    { name: 'outcome + LLM outcome', request: { ...base, id: 'out-1', class: 'outcome', kind: 'status', summary: '构建完成' }, judged: outcomeJudge },
    { name: 'quiet/floor/cap decide', request: { ...base, id: 'dec-1', class: 'decide', priority: 0, summary: '要决定' } },
    { name: 'task escape', request: { ...base, id: 'task-1', kind: 'task', summary: '帮我截图' } },
    { name: 'irreversible', request: { ...base, id: 'irr-1', class: 'deadline', priority: 3, summary: '线上迁移', irreversible: true } },
  ];
  for (const c of cases) {
    const out = decideAllocation({ request: c.request, frame, events: [], now: new Date('2026-12-17T03:00:00Z'), judged: c.judged, modelReady: false });
    assert.equal(out.allocation.disposition, 'accept', c.name);
    assert.equal(out.allocation.form, 'now', c.name);
    assert.equal(out.allocation.visibility, 'surfaced', c.name);
    assert.equal(out.allocation.release, 'wait', c.name);
    assert.equal(out.allocation.reason, ATTN_UNAVAILABLE_REASON, c.name);
    assert.equal(out.allocation.autonomy, undefined, c.name + ': no autonomy audit');
    assert.deepEqual(out.escapes, [], c.name + ': no deterministic escapes');
    assert.equal(out.allocation.policyRef, undefined, c.name);
  }
  assert.equal(autonomyAllows(frame, 'prepare_context', false), false);
  assert.equal(autonomyAllows(frame, 'low_risk_decide', false), false);
  assert.deepEqual(autonomyAudit(frame, 'bounded_act', false), { level: 0, capability: 'bounded_act', allowed: false });
  assert.equal(describeCapabilities(frame, [], false).some(c => c.granted), false);
  assert.equal(findBoundedActGrant(frame, 'dsh.approval', 'bash', new Date(), false), undefined);
});

test('unready ingest: no judge/prepared, no merge/burst, conservative accept with no autonomy', async () => {
  await withConfig(bothMock, async () => {
    const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-unready-ing-')), 'ledger.jsonl'));
    const req: AttentionRequest = { id: 'u-out', source: 'claude', summary: 'please confirm', class: 'outcome', priority: 1, kind: 'status' };
    const exploding = { doGenerate: async () => { throw new Error('judge must not be called'); } } as any;
    const res = await ingestRequest(req, frame, ledger, { judge: true, model: exploding });
    assert.equal(res.kind, 'ingested');
    if (res.kind !== 'ingested') return;
    assert.equal(res.allocation.disposition, 'accept');
    assert.equal(res.allocation.reason, ATTN_UNAVAILABLE_REASON);
    assert.equal(res.allocation.form, 'now'); assert.equal(res.allocation.visibility, 'surfaced');
    assert.equal(res.allocation.autonomy, undefined);
    assert.equal(res.request.class, 'outcome', 'no deterministic class rewrite');
    const kinds = ledger.all().map(e => e.kind);
    assert.equal(kinds.includes('judge'), false, 'judge must not run without A_attn');
    assert.equal(kinds.includes('prepared'), false, 'prepare_context must not run without A_attn');
    assert.equal(kinds.includes('policy_hit'), false);
    // same-summary duplicate is not merged without A_attn
    const res2 = await ingestRequest({ ...req, id: 'u-out-2' }, frame, ledger);
    assert.equal(res2.kind, 'ingested');
    const allocs = ledger.all().filter((e): e is Extract<typeof e, { kind: 'allocation' }> => e.kind === 'allocation');
    assert.equal(allocs.length, 2);
    assert.equal(ledger.all().some(e => e.kind === 'merge'), false);
    // DSH consecutive turn_end is not burst-coalesced without A_attn
    const t1 = { id: 'dsh:s:turn_end:1', source: 'dsh', summary: 'first', class: 'outcome' as const, priority: 1, kind: 'status' as const, provenance: 'agent_output' as const };
    const t2 = { ...t1, id: 'dsh:s:turn_end:2', summary: 'second' };
    assert.equal((await ingestRequest(t1, frame, ledger)).kind, 'ingested');
    assert.equal((await ingestRequest(t2, frame, ledger)).kind, 'ingested');
    assert.equal(ledger.all().filter(e => e.kind === 'merge').length, 0);
  });
});

test('ready A_attn: normal capabilities, boundaries and judge outcome routing work again', () => {
  withConfig(readyConfig, () => {
    const r = attentionModelReadiness();
    assert.equal(r.ready, true);
    assert.equal(autonomyAllows(frame, 'low_risk_decide'), true);
    assert.equal(describeCapabilities(frame).filter(c => c.granted).length >= 4, true);
    assert.ok(findBoundedActGrant(frame, 'dsh.approval', 'bash'));
    const now = new Date('2026-12-17T03:00:00Z');
    const never = decideAllocation({ request: { id: 'n1', source: 'test', summary: 'never-match', class: 'signal', priority: 1 }, frame, events: [], now });
    assert.equal(never.allocation.disposition, 'reject');
    const oos = decideAllocation({ request: { id: 'o1', source: 'test', summary: '纯通知', class: 'signal', priority: 1 }, frame, events: [], now });
    assert.equal(oos.allocation.disposition, 'absorb');
    assert.equal(oos.allocation.reason, 'matches outOfScope');
    const out = decideAllocation({ request: { id: 'out1', source: 'test', summary: 'done', class: 'outcome', priority: 1, kind: 'status' }, frame, events: [], now, judged: outcomeJudge });
    assert.equal(out.allocation.disposition, 'absorb');
    assert.equal(out.allocation.reason, 'outcome absorbed');
    assert.equal(out.allocation.autonomy?.capability, 'low_risk_decide');
  });
});

test('unready UI API exposes modelReadiness/attnReady and no granted capabilities; ready config restores normal view', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-readiness-ui-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const prevConfig = process.env.HOZO_CONFIG;
  const cfg = join(dir, 'config.json');
  writeFileSync(cfg, JSON.stringify(bothMock));
  process.env.HOZO_CONFIG = cfg;
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'tok', framePath: fp });
  try {
    const off = await (await fetch(ui.url + 'api/autonomy')).json() as any;
    assert.equal(off.attnReady, false);
    assert.equal(off.level, 0);
    assert.equal(off.configuredLevel, 3);
    assert.equal(off.modelReadiness.ready, false);
    assert.equal(off.modelReadiness.judge.ready, false);
    assert.equal(off.modelReadiness.prepare.ready, false);
    assert.equal(off.disabledReason, ATTN_UNAVAILABLE_REASON);
    assert.equal(off.capabilityStatus.some((c: any) => c.granted), false);
    assert.deepEqual(off.capabilities, []);
    assert.equal(off.nextLevel, null);
    const st = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.equal(st.modelReadiness.ready, false);
    assert.equal(st.modelReadiness.judge.ready, false);
    const html = await (await fetch(ui.url)).text();
    assert.match(html, /autonomyDisabled/);
    assert.match(html, /A_attn 未启用/);
    const disclose = await fetch(ui.url + 'api/disclose', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'tok' }, body: JSON.stringify({ id: 'x', level: 'detail' }) });
    assert.equal(disclose.status, 400);
    assert.match(String(((await disclose.json()) as any).error), /A_attn unavailable: judge\/prepare not configured/);
    assert.equal(ledger.all().some(e => e.kind === 'prepared'), false, 'disclose must not write prepared when unready');
    // Switch to both-real config live: no restart needed, capabilities restored.
    writeFileSync(cfg, JSON.stringify(readyConfig));
    const on = await (await fetch(ui.url + 'api/autonomy')).json() as any;
    assert.equal(on.attnReady, true);
    assert.equal(on.level, 3);
    assert.equal(on.configuredLevel, 3);
    assert.equal(on.modelReadiness.ready, true);
    assert.deepEqual(on.capabilityStatus.filter((x: any) => x.granted).map((x: any) => x.id).sort(), ['low_risk_decide', 'prepare_context', 'reject_pseudo', 'self_heal']);
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
  }
});

test('unready A_attn surface lands in focus/now even outside windows or with windows=[]', async () => {
  await withConfig(bothMock, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hozo-readiness-surface-'));
    const fp = join(dir, 'work.md');
    writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
    const liveFrame = loadFrame(fp);
    assert.ok((liveFrame.windows || []).length > 0);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    const r = await ingestRequest({ id: 'surf-1', source: 'test', summary: '普通信号', class: 'signal', priority: 1 }, liveFrame, ledger);
    assert.equal(r.kind, 'ingested');
    for (const at of [new Date(2026, 11, 21, 10, 0), new Date(2026, 11, 21, 19, 0), new Date(2026, 11, 21, 23, 59)]) {
      const sp = surfacePayload(ledger, liveFrame, at);
      assert.equal(sp.groups.find((g: any) => g.id === 'focus')!.items.some((i: any) => i.id === 'surf-1'), true, 'focus at ' + at.toISOString());
      assert.equal(sp.groups.find((g: any) => g.id === 'upcoming')!.items.some((i: any) => i.id === 'surf-1'), false);
    }
    const noWin = { ...liveFrame, windows: [] };
    const sp2 = surfacePayload(ledger, noWin, new Date(2026, 11, 21, 10, 0));
    assert.equal(sp2.groups.find((g: any) => g.id === 'focus')!.items.some((i: any) => i.id === 'surf-1'), true, 'windows=[] still focus');
    assert.equal(sp2.groups.find((g: any) => g.id === 'upcoming')!.items.length, 0);
  });
});

test('unready CLI prepare/disclose/judge refuse clearly instead of using mock/rule or writing prepared', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-readiness-cli-'));
  const cfg = join(dir, 'mock.json');
  writeFileSync(cfg, JSON.stringify(bothMock));
  const fp = join(dir, 'work.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const ledger = join(dir, 'ledger.jsonl');
  const env = { ...process.env, HOZO_CONFIG: cfg, HOZO_ATTENTION_DIR: dir, HOZO_LEDGER: ledger, HOZO_FRAME: fp, DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', DASHSCOPE_API_KEY: '' };
  const run = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...args], { cwd: resolve('.'), env, encoding: 'utf8' });
  for (const args of [
    ['prepare', '--id', 'x'],
    ['prepare', '--id', 'x', '--llm'],
    ['disclose', '--id', 'x', '--level', 'detail'],
    ['judge', '--json', JSON.stringify({ id: 'j1', source: 'test', summary: 'x', class: 'signal', priority: 1 })],
  ]) {
    const out = run(args);
    assert.notEqual(out.status, 0, args.join(' ') + ' must fail when A_attn unavailable');
    assert.match(String(out.stderr ?? ''), /A_attn unavailable: judge\/prepare not configured/, args.join(' '));
  }
  const ingest = run(['ingest', '--judge', '--json', JSON.stringify({ id: 'nc-cli', source: 'test', summary: '没有 class 的请求', priority: 1 })]);
  assert.equal(ingest.status, 0, String(ingest.stderr));
  assert.match(String(ingest.stdout), /"disposition": "accept"/);
  assert.match(String(ingest.stdout), /A_attn unavailable: judge\/prepare not configured/);
  assert.equal(new Ledger(ledger).all().some(e => e.kind === 'prepared'), false);
});
