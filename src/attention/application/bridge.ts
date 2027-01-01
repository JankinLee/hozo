import type { Allocation, AttentionRequest } from '../core/types.js';
import type { EscapeHit } from '../core/escape.js';
import { authorityLabel, reasonLabel } from './reason-label.js';
import { isLegacyAbsorb, isNoAttentionOutcome } from '../core/allocation-semantics.js';

export interface BridgeOptions {
  design?: string;
  nature?: string;
  authority?: string;
  prior?: string;
  reentry?: string;
  escapes?: EscapeHit[];
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/**
 * A caller-supplied authority may only stand when it does not contradict the recorded allocation audit.
 * When no audit exists (legacy allocation without autonomy), there is nothing to contradict.
 */
function suppliedAuthorityAllowed(supplied: string, allocation: Allocation): boolean {
  const a = allocation.autonomy;
  if (!a) return true;
  if (a.allowed) return !/(未获授权|未授权|需人处理|需人|未判定)/.test(supplied);
  return !/(我可自决|已授权自决|可自决|无需)/.test(supplied);
}

/** Delivery is derived from the actual visibility, never from the recorded form slot alone. */
function deliveryLabel(allocation: Allocation): string {
  if (allocation.visibility === 'absorbed') return allocation.disposition === 'absorb' ? '不投放（历史记录）' : '不投放（无需关注）';
  return allocation.form;
}

function dispositionLabel(allocation: Allocation): string {
  return isLegacyAbsorb(allocation) ? '历史记录（不投放）' : allocation.disposition;
}

/**
 * release is a signal to the requester, not the capability that authorized the allocation.
 * low-risk outcome no-attention (low_risk_decide) sends no signal (n/a). Older records still carry the
 * legacy enum slot `self_heal`; show it as legacy without letting it read like self_heal authority.
 */
function releaseLabel(allocation: Allocation): string {
  const outcomeAbsorb = isNoAttentionOutcome(allocation) && allocation.visibility === 'absorbed';
  if (outcomeAbsorb) {
    if (allocation.release === 'self_heal') return 'n/a（旧记录字段 self_heal，非授权能力）';
    return 'n/a';
  }
  return allocation.release;
}

export function renderBridge(request: AttentionRequest, allocation: Allocation, opts: BridgeOptions = {}): string {
  const suppliedNature = cleanText(opts.nature);
  const suppliedAuthority = cleanText(opts.authority);
  // Never fabricate a nature or an authority: default to 未判定 and derive authority from the recorded audit.
  const nature = suppliedNature || '未判定';
  const authority = suppliedAuthority && suppliedAuthorityAllowed(suppliedAuthority, allocation)
    ? suppliedAuthority
    : authorityLabel(allocation);
  const lines = [
    '【实现层】' + String(request.summary ?? '').replace(/\s+/g, ' ').trim(),
    '【设计层】' + (opts.design ?? '无'),
    '【性质/权限】' + nature + ' → ' + authority,
    '【依据】' + (opts.prior ?? '无先例'),
    '【落账】处置=' + dispositionLabel(allocation) + '；放行=' + releaseLabel(allocation) + '；投放=' + deliveryLabel(allocation) + '；visibility=' + (allocation.visibility === 'absorbed' ? '不投放' : allocation.visibility),
    '【证据】' + (request.evidenceRefs?.join(' · ') ?? '无'),
  ];

  if (allocation.execution !== 'n/a') {
    const reason = allocation.execution === 'human' ? '（原因：' + reasonLabel(allocation.reason) + '）' : '';
    lines.push('【执行】' + allocation.execution + reason);
  }
  if (opts.reentry) lines.push('【再入】' + opts.reentry);
  if (allocation.mergedFrom.length > 0) {
    lines.push('【合并】并入 ' + allocation.requestIds.join(','));
  }
  if (opts.escapes && opts.escapes.length > 0) {
    lines.push('【自检】' + opts.escapes.map(e => e.type).join(' · '));
  }
  return lines.join('\n');
}
