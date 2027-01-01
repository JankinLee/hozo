/**
 * Readable Chinese labels for allocation.reason / autonomy audit codes.
 * The raw code stays in the ledger and observability views; this is presentation only.
 */
import type { Allocation, ResolutionAuthorization } from '../core/types.js';

const CAPABILITY_LABELS: Record<string, string> = {
  prepare_context: '准备上下文',
  self_heal: '自愈决策（仅本地）',
  reject_pseudo: '打回伪注意力',
  low_risk_decide: '低风险本地代决',
  bounded_act: '有界代行',
};

const ESCAPE_LABELS: Record<string, string> = {
  task: '任务型：先走执行阶梯',
  decision: '低优先级决策：先查依据',
  verification: '要求人验证但未声明 oracle',
  analysis: '长文本无依据',
  status: '状态同步：无需关注',
  attribution: '错误无根因',
  boundary: '不可逆但未声明作用域',
};

/** Exact (non-parametric) reason codes → Chinese labels. */
export const REASON_LABELS: Record<string, string> = {
  'below priority floor': '低于优先级门槛',
  'matches outOfScope': '命中排除范围',
  'matches never': '命中永不打扰',
  'matches never (human boundary)': '命中永不打扰（人的硬边界）',
  'matches notManaged (human boundary)': '命中不接管边界（人的硬边界）',
  'outcome absorbed': '结果类本地记录（历史）',
  'low-risk outcome: local record': '低风险结果：无需关注',
  'outcome unjudged: present for human': '结果类未经模型判断，暂交你判断',
  'Hozo not ready: judge/prepare not configured': 'Hozo 未就绪：Judge/Prepare 未配置',
  'Hozo not ready: first-run frame not defined': 'Hozo 未就绪：首装 Frame 尚未定义',
  'Hozo unavailable: judge/prepare not configured': 'Hozo 未启用：Judge/Prepare 未配置',
  'A_attn unavailable: judge/prepare not configured': 'Hozo 未就绪：Judge/Prepare 未配置',
  'A_attn unavailable: first-run frame not defined': 'Hozo 未就绪：首装 Frame 尚未定义',
  'quiet hours': '静默时段',
  'default defer': '默认延后',
  'urgent override': '紧急越过窗口',
  'decide with priority>=2': '高优先级决定',
  'signal batched': '信号已批量',
  'reserve boost': '储备增益',
  'judge now': '模型判断现在',
  'judge defer': '模型判断延后',
  'judge batch': '模型判断批量',
  'judge batch but glance cap': '模型判断批量，但速览额度已满',
  'judge defer promoted: high value/cost': '高价值/成本：模型判断延后提升为速览',
  'judge batch demoted: low value/cost': '低价值/成本：模型判断速览降为延后',
  'value/cost promotion but glance cap': '高价值/成本提升被速览额度拦下',
  'interruption cap': '打断上限',
  'interruption and glance cap': '打断与速览额度已满',
  'deep cap': '深读额度已满',
  'deep and glance cap': '深读与速览额度已满',
  'glance cap': '速览额度已满',
  'scheduled': '已排期',
  'listed': '无需关注',
  'resurfaced by user': '用户重新浮现',
  'user pull now override': '用户拉到现在',
  'user pull now': '用户拉到现在',
  'deferred to debt': '已延后',
  'accepted and listed': '已接受，无需关注',
  'glance window is active': '速览窗口内',
  'waiting for its window': '已排期，等待窗口',
  'waiting for its dated window': '已排期，等待日期窗口',
  'now-form waiting for an active window': '已排期，等待当前投入窗口',
  'now-form waiting for its dated window': '已排期，等待日期窗口',
  'now-form within active window': '处于当前投入窗口',
  'now-form within active deep/medium window': '处于当前投入窗口',
  'batch has no window; listed': '批量无窗口，列入无需关注',
  'window id not in frame; listed': '窗口不在帧内，列入无需关注',
  'urgent: high-salience delivery may cross normal window': '紧急越过窗口',
  'no frame: legacy pending view': '未立帧（兼容视图）',
  'escape: status': '自检：状态同步 → 无需关注',
  'escape: task — delegate (no self-exec tool yet)': '自检：任务型 → 委派（尚无自执工具）',
  'deferred from UI': '你在界面上延后',
  'recent user action contradicted autonomous handling': '你最近的动作与此前自主处理相反',
  'observe: would hold (not applied)': '观察：本会暂缓（未生效）',
  'N:1 merge': 'N:1 合并',
  'DSH burst coalesce': 'DSH 连发聚合',
  'learned window promotion': '学习：窗口提升',
  'learned cutJ resurface (pull-now after absorb)': '学习：本地记录后被拉到现在（历史）',
  'learned cutJ resurface (pull-now after no-attention)': '学习：无需关注后被拉到现在',
  'learned cutJ demotion (glance instead of now)': '学习：改为速览而非现在',
  'superseded by new confirmation for same target+source scope': '被同范围新确认取代',
  'no_applicable_signal': '无可应用信号',
  'covered_by_autonomy_hold': '被自主校准暂缓覆盖',
  'status sync: local record': '状态同步：无需关注',
  'm10: source analysis required': '依据不足：打回来源继续分析',
};

const CAPABILITY_LABELS_EN: Record<string, string> = {
  prepare_context: 'Prepare context',
  self_heal: 'Self-heal decision (local)',
  reject_pseudo: 'Reject pseudo-attention',
  low_risk_decide: 'Low-risk local decision',
  bounded_act: 'Bounded act',
};

const ESCAPE_LABELS_EN: Record<string, string> = {
  task: 'Task: execution ladder first',
  decision: 'Low-priority decision: check grounds first',
  verification: 'Asks a human to verify without an oracle',
  analysis: 'Long text without grounds',
  status: 'Status sync: no attention needed',
  attribution: 'Error without root cause',
  boundary: 'Irreversible without declared scope',
};

/** Exact reason codes → readable English labels (presentation only; raw values stay in ledger). */
export const REASON_LABELS_EN: Record<string, string> = {
  'below priority floor': 'Below priority floor',
  'matches outOfScope': 'Matches outOfScope',
  'matches never': 'Matches never',
  'matches never (human boundary)': 'Matches never (human boundary)',
  'matches notManaged (human boundary)': 'Matches notManaged (human boundary)',
  'outcome absorbed': 'Outcome local record (legacy)',
  'low-risk outcome: local record': 'Low-risk outcome: no attention needed',
  'outcome unjudged: present for human': 'Outcome not model-judged; presented to you',
  'Hozo not ready: judge/prepare not configured': 'Hozo not ready: Judge/Prepare not configured',
  'Hozo not ready: first-run frame not defined': 'Hozo not ready: first-run Frame not defined',
  'A_attn unavailable: judge/prepare not configured': 'Hozo not ready: Judge/Prepare not configured',
  'A_attn unavailable: first-run frame not defined': 'Hozo not ready: first-run Frame not defined',
  'Hozo unavailable: judge/prepare not configured': 'Hozo not enabled: Judge/Prepare not configured',
  'quiet hours': 'Quiet hours',
  'default defer': 'Default defer',
  'urgent override': 'Urgent override',
  'decide with priority>=2': 'High-priority decision',
  'signal batched': 'Signal batched',
  'reserve boost': 'Reserve boost',
  'judge now': 'Model judged: now',
  'judge defer': 'Model judged: defer',
  'judge batch': 'Model judged: batch',
  'judge batch but glance cap': 'Model judged batch; glance cap reached',
  'judge defer promoted: high value/cost': 'High value/cost: model defer promoted to glance',
  'judge batch demoted: low value/cost': 'Low value/cost: model glance demoted to defer',
  'value/cost promotion but glance cap': 'Promoted by value/cost but blocked by glance cap',
  'interruption cap': 'Interruption cap reached',
  'interruption and glance cap': 'Interruption and glance caps reached',
  'deep cap': 'Deep budget reached',
  'deep and glance cap': 'Deep and glance budgets reached',
  'glance cap': 'Glance budget reached',
  'scheduled': 'Scheduled',
  'listed': 'No attention needed',
  'resurfaced by user': 'Resurfaced by user',
  'user pull now override': 'Pulled to now by user',
  'user pull now': 'Pulled to now by user',
  'deferred to debt': 'Deferred',
  'accepted and listed': 'Accepted, no attention needed',
  'glance window is active': 'Glance window active',
  'waiting for its window': 'Scheduled; waiting for window',
  'waiting for its dated window': 'Scheduled; waiting for dated window',
  'now-form waiting for an active window': 'Scheduled; waiting for an active window',
  'now-form waiting for its dated window': 'Scheduled; waiting for a dated window',
  'now-form within active window': 'Within an active window',
  'now-form within active deep/medium window': 'Within an active deep/medium window',
  'batch has no window; listed': 'Batch has no window; listed as no-attention',
  'window id not in frame; listed': 'Window not in Frame; listed as no-attention',
  'urgent: high-salience delivery may cross normal window': 'Urgent: high-salience delivery may cross normal window',
  'no frame: legacy pending view': 'No Frame: legacy pending view',
  'escape: status': 'Self-check: status sync → no attention needed',
  'escape: task — delegate (no self-exec tool yet)': 'Self-check: task → delegate (no self-exec tool yet)',
  'deferred from UI': 'Deferred from UI',
  'recent user action contradicted autonomous handling': 'Recent user action contradicted autonomous handling',
  'observe: would hold (not applied)': 'Observe: would hold (not applied)',
  'N:1 merge': 'N:1 merge',
  'DSH burst coalesce': 'DSH burst coalesce',
  'learned window promotion': 'Learned window promotion',
  'learned cutJ resurface (pull-now after absorb)': 'Learned: resurface after local record (legacy)',
  'learned cutJ resurface (pull-now after no-attention)': 'Learned: resurface after no-attention',
  'learned cutJ demotion (glance instead of now)': 'Learned: glance instead of now',
  'superseded by new confirmation for same target+source scope': 'Superseded by new confirmation for same target+source scope',
  'no_applicable_signal': 'No applicable signal',
  'covered_by_autonomy_hold': 'Covered by autonomy hold',
  'status sync: local record': 'Status sync: no attention needed',
  'm10: source analysis required': 'Insufficient grounds: returned to source for analysis',
};

function translatePart(part: string, en = false): string {
  const labels = en ? REASON_LABELS_EN : REASON_LABELS;
  if (labels[part]) return labels[part];
  let m = /^policy (P-ATTN-\d+) not confirmed: present for human$/.exec(part);
  if (m) return en ? 'Policy ' + m[1] + ' not confirmed in Frame; presented to you' : '策略 ' + m[1] + ' 未在帧中确认，交你判断';
  m = /^autonomy below ([a-z_]+): present for human$/.exec(part);
  if (m) return en ? 'Autonomy too low (' + (CAPABILITY_LABELS_EN[m[1]] ?? m[1]) + '); presented to you' : '自主等级不足，未获授权「' + (CAPABILITY_LABELS[m[1]] ?? m[1]) + '」，交你判断';
  m = /^calibration hold \((.+?)\): present for human$/.exec(part);
  if (m) return en ? 'Calibration hold (' + m[1] + '); presented to you' : '校准暂缓（' + m[1] + '），交你判断';
  m = /^calibration hold \((.+?)\)(?:: (.+))?$/.exec(part);
  if (m) return en ? 'Calibration hold (' + m[1] + ')' + (m[2] ? ': ' + translatePart(m[2], true) : '') : '校准暂缓（' + m[1] + '）' + (m[2] ? '：' + translatePart(m[2]) : '');
  m = /^(?:now-form )?missed its window on (.+)$/.exec(part);
  if (m) return en ? 'Expired (window ended ' + m[1] + ')' : '已过期（窗口结束于 ' + m[1] + '）';
  m = /^escape: (.+)$/.exec(part);
  if (m) {
    if (en) {
      const types = m[1].split(',').map(t => ESCAPE_LABELS_EN[t.trim()] ?? t.trim()).join('; ');
      return 'Self-check: ' + types;
    }
    const types = m[1].split(',').map(t => ESCAPE_LABELS[t.trim()] ?? t.trim()).join('；');
    return '自检：' + types;
  }
  m = /^escape guard: (.+)$/.exec(part);
  if (m) return en ? 'Self-check guard: ' + (m[1] === 'irreversible' ? 'irreversible; routed to human' : m[1]) : '自检守卫：' + (m[1] === 'irreversible' ? '不可逆，转人处理' : m[1]);
  return part;
}

/** Translate a (possibly compound, ` | `-joined) reason string. Unknown codes pass through. */
export function reasonLabel(reason: string | null | undefined): string {
  const raw = String(reason ?? '').trim();
  if (!raw) return '';
  return raw.split(' | ').map(part => translatePart(part.trim())).join(' · ');
}

/** English presentation label for a (possibly compound) allocation reason; raw values stay in ledger. */
export function reasonLabelEn(reason: string | null | undefined): string {
  const raw = String(reason ?? '').trim();
  if (!raw) return '';
  return raw.split(' | ').map(part => translatePart(part.trim(), true)).join(' · ');
}

/** Authority line derived ONLY from the allocation's recorded autonomy audit. */
export function authorityLabel(allocation: Pick<Allocation, 'autonomy'> | null | undefined): string {
  const a = allocation?.autonomy;
  if (!a) return '未判定';
  const capability = a.capability ? '（' + a.capability + '）' : '';
  return a.allowed ? '已授权自决' + capability : '未获授权需人处理' + capability;
}

/** English presentation of the same recorded autonomy audit; no inference beyond allocation.autonomy. */
export function authorityLabelEn(allocation: Pick<Allocation, 'autonomy'> | null | undefined): string {
  const a = allocation?.autonomy;
  if (!a) return 'Not evaluated';
  const capability = a.capability ? ' (' + a.capability + ')' : '';
  return a.allowed ? 'Authorized by autonomy' + capability : 'Not authorized; needs you' + capability;
}

/** Authority for an a_attn source action comes from the resolution record, not allocation.autonomy. */
export function resolutionAuthorityLabel(auth: ResolutionAuthorization | null | undefined): string {
  if (!auth) return '未判定';
  let s = (auth.allowed ? '已授权代行' : '未获授权需人处理') + (auth.capability ? '（' + auth.capability + '）' : '');
  if (auth.grantCapability) s += ' · 授权 ' + auth.grantCapability + (auth.grantVerb ? ':' + auth.grantVerb : '');
  if (auth.policyId) s += ' · 策略 ' + auth.policyId;
  return s;
}

export function resolutionAuthorityLabelEn(auth: ResolutionAuthorization | null | undefined): string {
  if (!auth) return 'Not evaluated';
  let s = (auth.allowed ? 'Authorized action' : 'Not authorized; needs you') + (auth.capability ? ' (' + auth.capability + ')' : '');
  if (auth.grantCapability) s += ' · grant ' + auth.grantCapability + (auth.grantVerb ? ':' + auth.grantVerb : '');
  if (auth.policyId) s += ' · policy ' + auth.policyId;
  return s;
}
