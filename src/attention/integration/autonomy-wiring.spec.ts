import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { ingestRequest } from '../application/ingest.js';
import { reallocateWithJudge } from '../application/reallocate.js';
import { startAttentionDaemon, type DaemonConfig } from '../transport/daemon.js';
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot, LedgerEvent } from '../core/types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: ['纯通知'], never: ['never-match'], notManaged: [],
  windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep' }], priorityRules: [],
  raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-06'] }, autonomy: { level: 2 },
};
const frameYaml = [
  '# n3 wiring frame', '', '```yaml', 'domain: work', 'version: 1', 'status: active', 'todo: []',
  'goal:', '  - { id: g1, text: "n3 wiring", doneWhen: "n3 done" }', 'outOfScope: ["纯通知"]', 'never: ["never-match"]',
  'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep }', 'priorityRules: []',
  'budget: { deepPerDay: 6, glancePerDay: 20, interruptionsPerHour: 3 }', 'policies: [P-ATTN-02, P-ATTN-03, P-ATTN-06]', 'autonomy: { level: 2 }', '```', '',
].join('\n');

function req(id: string, summary = '纯通知：' + id): AttentionRequest {
  return { id, source: 'claude', summary, class: 'signal', priority: 1, kind: 'task' };
}
function alloc(id: string, at: string, extra: Partial<Allocation> = {}): Allocation {
  return { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: at, ...extra };
}
function seedHoldEvents(): LedgerEvent[] {
  const r = req('p1');
  const absorbed = alloc('p1', '2026-12-10T00:01:00.000Z', { disposition: 'absorb', release: 'self_heal', form: 'batch', visibility: 'listed', autonomy: { level: 2, capability: 'self_heal', allowed: true } });
  return [
    { kind: 'request_received', at: '2026-12-10T00:01:00.000Z', request: r },
    { kind: 'allocation', at: '2026-12-10T00:01:00.000Z', allocation: absorbed },
    { kind: 'allocation', at: '2026-12-10T00:02:00.000Z', allocation: { ...absorbed, pulledNow: true, disposition: 'accept', release: 'wait', form: 'now', visibility: 'surfaced', revision: 2, reason: 'user pull now', decidedAt: '2026-12-10T00:02:00.000Z' } },
  ];
}
function seededLedger(dir: string): Ledger {
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  for (const e of seedHoldEvents()) ledger.append(e);
  return ledger;
}
async function withCalibration<T>(mode: 'hold' | 'observe', fn: () => Promise<T> | T): Promise<T> {
  const saved = process.env.HOZO_AUTONOMY_CALIBRATION;
  process.env.HOZO_AUTONOMY_CALIBRATION = mode;
  try { return await fn(); } finally {
    if (saved === undefined) delete process.env.HOZO_AUTONOMY_CALIBRATION; else process.env.HOZO_AUTONOMY_CALIBRATION = saved;
  }
}

test('ingestRequest: hold vs observe via the real ingest entry point', async () => {
  for (const mode of ['hold', 'observe'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'hozo-n3-ingest-'));
    const ledger = seededLedger(dir);
    const result = await withCalibration(mode, () => ingestRequest(req('n1'), frame, ledger));
    assert.equal(result.kind, 'ingested');
    if (result.kind === 'ingested') {
      assert.equal(result.allocation.disposition, 'accept', mode);
      assert.equal(result.allocation.visibility, mode === 'hold' ? 'surfaced' : 'absorbed', mode);
    }
    assert.ok(ledger.all().some(e => e.kind === 'calibration_hold' && e.requestId === 'n1'), 'calibration audit event written for ' + mode);
  }
});

test('reallocateWithJudge: hold vs observe through the reallocation entry point', async () => {
  const judged: JudgeSnapshot = { class: 'signal', priority: 1, kind: 'task', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'batch', rationale: 'test judge' };
  for (const mode of ['hold', 'observe'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'hozo-n3-realloc-'));
    const ledger = seededLedger(dir);
    const result = await withCalibration(mode, () => reallocateWithJudge(req('n1'), frame, judged, ledger, new Date('2026-12-10T03:00:00.000Z'), 2));
    assert.equal(result.allocation.disposition, 'accept', mode);
    assert.equal(result.allocation.visibility, mode === 'hold' ? 'surfaced' : 'absorbed', mode);
    assert.equal(result.allocation.revision, 2);
    if (mode === 'hold') assert.deepEqual(result.allocation.calibration?.held, ['self_heal']);
  }
});

test('CLI ingest honours hold vs observe', () => {
  const root = resolve('.');
  for (const mode of ['hold', 'observe'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'hozo-n3-cli-'));
    const framePath = join(dir, 'frame.md');
    const ledgerPath = join(dir, 'ledger.jsonl');
    const requestPath = join(dir, 'request.json');
    writeFileSync(framePath, frameYaml);
    writeFileSync(requestPath, JSON.stringify(req('cli-1')));
    const seed = new Ledger(ledgerPath);
    for (const e of seedHoldEvents()) seed.append(e);
    const out = execFileSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', 'ingest', '--file', requestPath], {
      cwd: root, encoding: 'utf8',
      env: { ...process.env, HOZO_LEDGER: ledgerPath, HOZO_FRAME: framePath, HOZO_ATTENTION_DIR: dir, HOZO_AUTONOMY_CALIBRATION: mode },
    });
    assert.match(out, /"disposition":\s*"accept"/, 'CLI ingest ' + mode);
    if (mode === 'observe') assert.match(out, /"visibility":\s*"absorbed"/, 'CLI ingest observe is no-attention');
  }
});

test('fixed test clock reaches spawned Node processes', () => {
  const childNow = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(Date.now()))'], { encoding: 'utf8' }));
  assert.ok(Math.abs(childNow - Date.now()) < 5000, `child clock must stay fixed; parent=${Date.now()} child=${childNow}`);
});

test('daemon: Claude Notification path honours hold vs observe', async () => {
  for (const mode of ['hold', 'observe'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'hozo-n3-daemon-'));
    const framePath = join(dir, 'frame.md');
    const ledgerPath = join(dir, 'ledger.jsonl');
    const sourcesPath = join(dir, 'sources.yaml');
    writeFileSync(framePath, frameYaml);
    writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n');
    const seed = new Ledger(ledgerPath);
    for (const e of seedHoldEvents()) seed.append(e);
    const config: DaemonConfig = { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false };
    await withCalibration(mode, async () => {
      const daemon = await startAttentionDaemon({
        token: 't', port: 0, framePath, ledgerPath, sourcesPath,
        heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'), config,
      });
      try {
        const res = await fetch(daemon.handle.url, {
          method: 'POST',
          headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
          body: JSON.stringify({ hook_event_name: 'Notification', session_id: 's', message: '纯通知：daemon 测试' }),
        });
        assert.equal(res.status, 200);
        let allocations: Allocation[] = [];
        for (let i = 0; i < 60; i++) {
          const evs = new Ledger(ledgerPath).all();
          const last = evs.filter((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation').at(-1);
          if (last && last.allocation.requestIds[0] !== 'p1') { allocations = [last.allocation]; break; }
          await new Promise(r => setTimeout(r, 50));
        }
        assert.ok(allocations.length > 0, 'new allocation exists');
        assert.equal(allocations[0].disposition, 'accept', 'daemon ' + mode);
        assert.equal(allocations[0].visibility, mode === 'hold' ? 'surfaced' : 'absorbed', 'daemon ' + mode);
      } finally { await daemon.close(); }
    });
  }
});
