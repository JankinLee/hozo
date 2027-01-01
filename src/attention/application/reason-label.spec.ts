import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REASON_LABELS, REASON_LABELS_EN, authorityLabel, authorityLabelEn, reasonLabel, reasonLabelEn, resolutionAuthorityLabel, resolutionAuthorityLabelEn } from './reason-label.js';
import { Ledger } from '../infrastructure/ledger.js';
import { surfacePayload } from '../transport/ui-read-model.js';
import type { Allocation, AttentionRequest } from '../core/types.js';

test('reasonLabel maps policy/autonomy/calibration reasons to readable Chinese', () => {
  assert.equal(reasonLabel('policy P-ATTN-02 not confirmed: present for human'), '策略 P-ATTN-02 未在帧中确认，交你判断');
  assert.equal(reasonLabel('autonomy below low_risk_decide: present for human'), '自主等级不足，未获授权「低风险本地代决」，交你判断');
  assert.equal(reasonLabel('autonomy below self_heal: present for human'), '自主等级不足，未获授权「自愈决策（仅本地）」，交你判断');
  assert.equal(reasonLabel('calibration hold (mem_abc): present for human'), '校准暂缓（mem_abc），交你判断');
  assert.equal(reasonLabel('calibration hold (mem_abc): recent user action contradicted autonomous handling'), '校准暂缓（mem_abc）：你最近的动作与此前自主处理相反');
  assert.equal(reasonLabel('observe: would hold (not applied)'), '观察：本会暂缓（未生效）');
  assert.equal(reasonLabel('outcome absorbed'), '结果类本地记录（历史）');
  assert.equal(reasonLabel('Hozo unavailable: judge/prepare not configured'), 'Hozo 未启用：Judge/Prepare 未配置');
  assert.equal(reasonLabel('now-form missed its window on 2026-12-16'), '已过期（窗口结束于 2026-12-16）');
  assert.equal(reasonLabel('escape: status'), '自检：状态同步 → 无需关注');
});

test('reasonLabel translates compound reasons and leaves unknown codes untouched', () => {
  assert.equal(reasonLabel('matches outOfScope | N:1 merge'), '命中排除范围 · N:1 合并');
  assert.equal(reasonLabel('outcome absorbed | DSH burst coalesce'), '结果类本地记录（历史） · DSH 连发聚合');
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
  assert.equal(authorityLabelEn(undefined), 'Not evaluated');
  assert.equal(authorityLabelEn({ autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } }), 'Authorized by autonomy (low_risk_decide)');
  assert.equal(authorityLabelEn({ autonomy: { level: 2, capability: 'low_risk_decide', allowed: false } }), 'Not authorized; needs you (low_risk_decide)');
  assert.equal(resolutionAuthorityLabel(undefined), '未判定');
  assert.equal(resolutionAuthorityLabel({ level: 3, capability: 'dsh.approval', allowed: true }), '已授权代行（dsh.approval）');
  assert.equal(resolutionAuthorityLabelEn({ level: 3, capability: 'dsh.approval', allowed: true }), 'Authorized action (dsh.approval)');
  assert.equal(resolutionAuthorityLabel({ level: 3, capability: 'dsh.approval', allowed: true, grantCapability: 'bounded_act', grantVerb: 'allow_once', policyId: 'P-ATTN-02' }), '已授权代行（dsh.approval） · 授权 bounded_act:allow_once · 策略 P-ATTN-02');
  assert.equal(resolutionAuthorityLabelEn({ level: 3, capability: 'dsh.approval', allowed: true, grantCapability: 'bounded_act', grantVerb: 'allow_once', policyId: 'P-ATTN-02' }), 'Authorized action (dsh.approval) · grant bounded_act:allow_once · policy P-ATTN-02');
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
  assert.equal(item.reasonLabelEn, 'Policy P-ATTN-02 not confirmed in Frame; presented to you');
  assert.equal(item.authorityLabel, '未获授权需人处理（low_risk_decide）');
});

test('reasonLabelEn maps known codes, parametric reasons, compounds and leaves unknown codes untouched', () => {
  assert.equal(reasonLabelEn('outcome absorbed'), 'Outcome local record (legacy)');
  assert.equal(reasonLabelEn('Hozo unavailable: judge/prepare not configured'), 'Hozo not enabled: Judge/Prepare not configured');
  assert.equal(reasonLabelEn('below priority floor'), 'Below priority floor');
  assert.equal(reasonLabelEn('policy P-ATTN-02 not confirmed: present for human'), 'Policy P-ATTN-02 not confirmed in Frame; presented to you');
  assert.equal(reasonLabelEn('autonomy below low_risk_decide: present for human'), 'Autonomy too low (Low-risk local decision); presented to you');
  assert.equal(reasonLabelEn('calibration hold (mem_abc): recent user action contradicted autonomous handling'), 'Calibration hold (mem_abc): Recent user action contradicted autonomous handling');
  assert.equal(reasonLabelEn('now-form missed its window on 2026-12-16'), 'Expired (window ended 2026-12-16)');
  assert.equal(reasonLabelEn('escape: task,status'), 'Self-check: Task: execution ladder first; Status sync: no attention needed');
  assert.equal(reasonLabelEn('learned cutJ resurface (pull-now after absorb)'), 'Learned: resurface after local record (legacy)');
  assert.equal(reasonLabelEn('learned cutJ demotion (glance instead of now)'), 'Learned: glance instead of now');
  assert.equal(reasonLabelEn('deferred from UI'), 'Deferred from UI');
  assert.equal(reasonLabelEn('matches outOfScope | N:1 merge'), 'Matches outOfScope · N:1 merge');
  assert.equal(reasonLabelEn('something brand new'), 'something brand new');
  assert.equal(reasonLabelEn(''), '');
  assert.equal(reasonLabelEn(undefined), '');
});

test('Chinese and English explicit reason maps cover the same codes', () => {
  assert.deepEqual(Object.keys(REASON_LABELS).sort(), Object.keys(REASON_LABELS_EN).sort());
});

test('boundary and value/cost reasons have readable Chinese labels', () => {
  assert.equal(reasonLabel('matches notManaged (human boundary)'), '命中不接管边界（人的硬边界）');
  assert.equal(reasonLabel('judge defer promoted: high value/cost'), '高价值/成本：模型判断延后提升为速览');
  assert.equal(reasonLabel('judge batch demoted: low value/cost'), '低价值/成本：模型判断速览降为延后');
});
