/**
 * Readable Chinese labels for allocation.reason / autonomy audit codes.
 * The raw code stays in the ledger and observability views; this is presentation only.
 */
import type { Allocation } from './core/types.js';

const CAPABILITY_LABELS: Record<string, string> = {
  prepare_context: '准备上下文',
  self_heal: '自愈放行',
  reject_pseudo: '打回伪注意力',
  low_risk_decide: '低风险自决',
  bounded_act: '有界代行',
};

const ESCAPE_LABELS: Record<string, string> = {
  task: '任务型：先走执行阶梯',
  decision: '低优先级决策：先查依据',
  verification: '要求人验证但未声明 oracle',
  analysis: '长文本无依据',
  status: '状态同步：可吸收为摘要',
  attribution: '错误无根因',
  boundary: '不可逆但未声明作用域',
};

/** Exact (non-parametric) reason codes → Chinese labels. */
export const REASON_LABELS: Record<string, string> = {
  'below priority floor': '低于优先级门槛',
  'matches outOfScope': '命中排除范围',
  'matches never': '命中永不打扰',
  'matches never (human boundary)': '命中永不打扰（人的硬边界）',
  'outcome absorbed': '结果类已吸收',
  'outcome unjudged: present for human': '结果类未经模型判断，暂交你判断',
  'A_attn unavailable: judge/prepare not configured': 'A_attn 未启用：Judge/Prepare 未配置',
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
  'interruption cap': '打断上限',
  'interruption and glance cap': '打断与速览额度已满',
  'deep cap': '深读额度已满',
  'deep and glance cap': '深读与速览额度已满',
  'glance cap': '速览额度已满',
  'scheduled': '等窗口',
  'listed': '只读摘要',
  'resurfaced by user': '用户重新浮现',
  'user pull now override': '用户拉到现在',
  'user pull now': '用户拉到现在',
  'deferred to debt': '已暂缓',
  'accepted and listed': '已接受为只读摘要',
  'glance window is active': '速览窗口内',
  'waiting for its window': '等待窗口',
  'waiting for its dated window': '等待日期窗口',
  'now-form waiting for an active window': '等待当前投入窗口',
  'now-form waiting for its dated window': '等待日期窗口',
  'now-form within active window': '处于当前投入窗口',
  'now-form within active deep/medium window': '处于当前投入窗口',
  'batch has no window; listed': '批量无窗口，仅列摘要',
  'window id not in frame; listed': '窗口不在帧内，仅列摘要',
  'urgent: high-salience delivery may cross normal window': '紧急越过窗口',
  'no frame: legacy pending view': '未立帧（兼容视图）',
  'escape: status': '自检：状态同步 → 吸收为摘要',
  'escape: task — delegate (no self-exec tool yet)': '自检：任务型 → 委派（尚无自执工具）',
  'deferred from UI': '你在界面上延后',
  'recent user action contradicted autonomous handling': '你最近的动作与此前自主处理相反',
  'observe: would hold (not applied)': '观察：本会暂缓（未生效）',
  'N:1 merge': 'N:1 合并',
  'DSH burst coalesce': 'DSH 连发聚合',
  'learned window promotion': '学习：窗口提升',
  'learned cutJ resurface (pull-now after absorb)': '学习：吸收后才拉到现在',
  'learned cutJ demotion (glance instead of now)': '学习：改为速览而非现在',
  'superseded by new confirmation for same target+source scope': '被同范围新确认取代',
  'no_applicable_signal': '无可应用信号',
  'covered_by_autonomy_hold': '被自主校准暂缓覆盖',
};

function translatePart(part: string): string {
  if (REASON_LABELS[part]) return REASON_LABELS[part];
  let m = /^policy (P-ATTN-\d+) not confirmed: present for human$/.exec(part);
  if (m) return '策略 ' + m[1] + ' 未在帧中确认，交你判断';
  m = /^autonomy below ([a-z_]+): present for human$/.exec(part);
  if (m) return '自主等级不足，未获授权「' + (CAPABILITY_LABELS[m[1]] ?? m[1]) + '」，交你判断';
  m = /^calibration hold \((.+?)\): present for human$/.exec(part);
  if (m) return '校准暂缓（' + m[1] + '），交你判断';
  m = /^calibration hold \((.+?)\)(?:: (.+))?$/.exec(part);
  if (m) return '校准暂缓（' + m[1] + '）' + (m[2] ? '：' + translatePart(m[2]) : '');
  m = /^(?:now-form )?missed its window on (.+)$/.exec(part);
  if (m) return '已错过窗口（' + m[1] + '）';
  m = /^escape: (.+)$/.exec(part);
  if (m) {
    const types = m[1].split(',').map(t => ESCAPE_LABELS[t.trim()] ?? t.trim()).join('；');
    return '自检：' + types;
  }
  m = /^escape guard: (.+)$/.exec(part);
  if (m) return '自检守卫：' + (m[1] === 'irreversible' ? '不可逆，转人处理' : m[1]);
  return part;
}

/** Translate a (possibly compound, ` | `-joined) reason string. Unknown codes pass through. */
export function reasonLabel(reason: string | null | undefined): string {
  const raw = String(reason ?? '').trim();
  if (!raw) return '';
  return raw.split(' | ').map(part => translatePart(part.trim())).join(' · ');
}

/** Authority line derived ONLY from the allocation's recorded autonomy audit. */
export function authorityLabel(allocation: Pick<Allocation, 'autonomy'> | null | undefined): string {
  const a = allocation?.autonomy;
  if (!a) return '未判定';
  const capability = a.capability ? '（' + a.capability + '）' : '';
  return a.allowed ? '已授权自决' + capability : '未获授权需人处理' + capability;
}
