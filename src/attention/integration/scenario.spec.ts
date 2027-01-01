import { test } from 'node:test';
import assert from 'node:assert/strict';
import { route as routeImpl } from '../core/router.js';
import { EMPTY_AUTONOMY_CALIBRATION } from '../core/types.js';
const route = (request: any, frame: any, now?: any, spend?: any, judged?: any) => routeImpl(request, frame, now, spend, judged, EMPTY_AUTONOMY_CALIBRATION);
import { allocationDeliveryState } from '../core/delivery-window.js';
import { computeSpend } from '../core/budget.js';
import { isDeliverableAccept } from '../core/allocation-semantics.js';
import type { AttentionRequest, Frame, LedgerEvent } from '../core/types.js';

const frame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: ['纯通知'], never: ['未@我的群聊'], notManaged: [], windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep', days: ['all'] }, { id: 'w2', start: '13:30', end: '13:45', depth: 'glance', days: ['all'] }], budget: { deepPerDay: 2, glancePerDay: 2, interruptionsPerHour: 1 }, priorityRules: [], raw: { policies: ['P-ATTN-02'] }, autonomy: { level: 2 } };
const req = (id: string, summary: string, cls: AttentionRequest['class'], priority: number, extra: Partial<AttentionRequest> = {}): AttentionRequest => ({ id, source: 'test', summary, class: cls, priority, ...extra });

test('复杂一天场景：打回、吸收、urgent、决策与预算路径', () => {
  const at = new Date(2026, 11, 14, 10, 0);
  const reqs = [
    req('n1', '未@我的群聊：今晚吃什么', 'signal', 1),
    req('o1', '纯通知：部署完成了', 'signal', 1),
    req('x1', 'PR 已合并', 'outcome', 1),
    req('u1', '线上支付不可用，立即确认回滚', 'deadline', 3, { irreversible: true }),
    req('d1', '选择数据库迁移方案', 'decide', 2),
    req('s1', '新 PR 等待 review', 'signal', 1),
    req('s2', '第二个 signal', 'signal', 1),
    req('s3', '第三个 signal', 'signal', 1),
  ];
  const events: LedgerEvent[] = [];
  const out: Record<string, any> = {};
  const outcomeJudge = { class: 'outcome' as const, priority: 1, kind: 'status' as const, v: { disagreement: 0.1, monitor: 0.5, option: 0.1, risk: 0.1 }, form: 'defer' as const, rationale: 'llm judged outcome' };
  const urgentJudge = { class: 'deadline' as const, priority: 3, kind: 'decision' as const, v: { disagreement: 0.6, monitor: 0.3, option: 0.2, risk: 0.6 }, form: 'now' as const, rationale: 'payment outage', origin: 'llm' as const, intent: 'decision' as const, m10: { sufficiency: 'sufficient' as const, grounds: { analyzed: ['rollback path'], impacts: ['payment outage'], missing: [] }, rationale: 'enough grounds' }, urgency: { immediate: true, evidence: ['支付中断每分钟造成损失'] } };
  for (const r of reqs) {
    const judgeFor = r.id === 'u1' ? urgentJudge : r.class === 'outcome' ? outcomeJudge : undefined;
    const a = route(r, frame, at, computeSpend(events, frame, at), judgeFor);
    out[r.id] = a;
    events.push({ kind: 'allocation', at: at.toISOString(), allocation: a });
    if (isDeliverableAccept(a)) {
      const ds = allocationDeliveryState(a, frame, at, false);
      if (ds.due) events.push({ kind: 'delivery', at: at.toISOString(), requestId: r.id, form: a.form, windowArrival: true });
    }
  }
  assert.equal(out.n1.disposition, 'reject'); assert.equal(out.n1.release, 'self_heal');
  assert.equal(out.o1.disposition, 'accept'); assert.equal(out.o1.visibility, 'absorbed');
  assert.equal(out.x1.disposition, 'accept'); assert.equal(out.x1.visibility, 'absorbed');
  assert.equal(out.u1.urgent, true); assert.equal(out.u1.form, 'now');
  assert.equal(out.d1.form, 'batch'); assert.match(out.d1.reason, /interruption cap/);
  assert.equal(out.s1.form, 'batch');
  assert.equal(out.s2.form, 'defer');
  assert.equal(out.s3.form, 'defer');
  assert.ok(computeSpend(events, frame, at).deepUsed <= 2);
});

test('复杂一天场景：quiet 不让 urgent 越过 never；普通 signal 延后到窗口', () => {
  const at = new Date(2026, 11, 14, 10, 0);
  const quietFrame: Frame = { ...frame, quiet: [{ start: '09:00', end: '11:00', days: ['all'] }] };
  const normal = route(req('q1', '新 PR 等待 review', 'signal', 1), quietFrame, at);
  assert.equal(normal.form, 'defer'); assert.equal(normal.reason, 'quiet hours');
  const urgentJudge = { class: 'deadline' as const, priority: 3, kind: 'decision' as const, v: { disagreement: 0.6, monitor: 0.3, option: 0.2, risk: 0.6 }, form: 'now' as const, rationale: 'outage', origin: 'llm' as const, intent: 'decision' as const, m10: { sufficiency: 'sufficient' as const, grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'enough' }, urgency: { immediate: true, evidence: ['线上故障影响用户'] } };
  const urgent = route(req('q2', '立即看：线上故障', 'deadline', 3), quietFrame, at, undefined, urgentJudge);
  assert.equal(urgent.form, 'now'); assert.equal(urgent.urgent, true);
  const plain = route(req('q2b', '普通 deadline', 'deadline', 3), quietFrame, at);
  assert.equal(plain.urgent, undefined); assert.equal(plain.form, 'defer', 'deadline alone does not cross quiet without A_hozo urgency evidence');
  const never = route(req('q3', '未@我的群聊：紧急?', 'deadline', 3), quietFrame, at);
  assert.equal(never.disposition, 'reject');
});

test('复杂一天场景：window 外进入 scheduled，过期变 missed', () => {
  const a = route(req('w1r', '新 PR 等待 review', 'signal', 1), frame, new Date(2026, 11, 14, 12, 0), { deepUsed: 0, glanceUsed: 0, interruptionsLastHour: 0, byBucket: { exception: 0, monitor: 0, investment: 0 }, total: 0 });
  assert.equal(allocationDeliveryState(a, frame, new Date(2026, 11, 14, 12, 0), false).due, false);
  assert.ok(a.windowDate);
  assert.equal(allocationDeliveryState(a, frame, new Date(2026, 11, 15, 12, 0), false).kind, 'missed');
});
