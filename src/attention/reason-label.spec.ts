import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorityLabel, reasonLabel } from './reason-label.js';
import { Ledger } from './ledger.js';
import { surfacePayload } from './ui-read-model.js';
import type { Allocation, AttentionRequest } from './core/types.js';

test('reasonLabel maps policy/autonomy/calibration reasons to readable Chinese', () => {
  assert.equal(reasonLabel('policy P-ATTN-02 not confirmed: present for human'), '策略 P-ATTN-02 未在帧中确认，交你判断');
  assert.equal(reasonLabel('autonomy below low_risk_decide: present for human'), '自主等级不足，未获授权「低风险自决」，交你判断');
  assert.equal(reasonLabel('autonomy below self_heal: present for human'), '自主等级不足，未获授权「自愈放行」，交你判断');
  assert.equal(reasonLabel('calibration hold (mem_abc): present for human'), '校准暂缓（mem_abc），交你判断');
  assert.equal(reasonLabel('calibration hold (mem_abc): recent user action contradicted autonomous handling'), '校准暂缓（mem_abc）：你最近的动作与此前自主处理相反');
  assert.equal(reasonLabel('observe: would hold (not applied)'), '观察：本会暂缓（未生效）');
  assert.equal(reasonLabel('outcome absorbed'), '结果类已吸收');
  assert.equal(reasonLabel('now-form missed its window on 2026-12-16'), '已错过窗口（2026-12-16）');
});

test('reasonLabel translates compound reasons and leaves unknown codes untouched', () => {
  assert.equal(reasonLabel('matches outOfScope | N:1 merge'), '命中排除范围 · N:1 合并');
  assert.equal(reasonLabel('outcome absorbed | DSH burst coalesce'), '结果类已吸收 · DSH 连发聚合');
  assert.equal(reasonLabel('something brand new'), 'something brand new');
  assert.equal(reasonLabel(''), '');
  assert.equal(reasonLabel(undefined), '');
  assert.equal(reasonLabel('matches never (human boundary)'), '命中永不打扰（人的硬边界）');
});

test('authorityLabel derives the three authority states from allocation.autonomy only', () => {
  assert.equal(authorityLabel(undefined), '未判定');
  assert.equal(authorityLabel({}), '未判定');
  assert.equal(authorityLabel({ autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } }), '已授权自决（low_risk_decide）');
  assert.equal(authorityLabel({ autonomy: { level: 2, capability: 'low_risk_decide', allowed: false } }), '未获授权需人处理（low_risk_decide）');
});

test('surface items expose reasonLabel and authorityLabel metadata without changing raw reason', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-reason-meta-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const request: AttentionRequest = { id: 'meta-1', source: 'dsh', summary: '结果回报', class: 'outcome', priority: 1 };
  ledger.append({ kind: 'request_received', at: '2026-12-17T00:00:00.000Z', request });
  const allocation: Allocation = {
    requestIds: ['meta-1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1,
    visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'policy P-ATTN-02 not confirmed: present for human',
    decidedAt: '2026-12-17T00:00:00.000Z', autonomy: { level: 2, capability: 'low_risk_decide', allowed: false },
  };
  ledger.append({ kind: 'allocation', at: '2026-12-17T00:00:00.000Z', allocation });
  const surface = surfacePayload(ledger, undefined);
  const item = surface.groups.flatMap(g => g.items).find((i: any) => i.id === 'meta-1');
  assert.ok(item);
  assert.equal(item.reason, 'policy P-ATTN-02 not confirmed: present for human');
  assert.equal(item.reasonLabel, '策略 P-ATTN-02 未在帧中确认，交你判断');
  assert.equal(item.authorityLabel, '未获授权需人处理（low_risk_decide）');
});
