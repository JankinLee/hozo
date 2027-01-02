import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LedgerEvent } from '../core/types.js';
import { ATTN_UNAVAILABLE_REASON, BOOTSTRAP_FRAME_REASON } from '../core/model-readiness.js';
import { writeTextAtomic } from './autonomy-recovery.js';
import { BRIDGE_CHOICE_CAPABILITY } from './bridge-choice.js';

export type FrictionKind = 'source_receipt_unresolved' | 'reply_outbox_stuck' | 'held_unreleased' | 'repeated_fallback' | 'repeated_ignore';

export interface FrictionCandidate {
  id: string;
  kind: FrictionKind;
  title: string;
  frequency: number;
  firstAt: string;
  lastAt: string;
  evidence: string[];
  /** Qualitative estimate, not a measured baseline; Friction Cards must replace it with real before/after evidence. */
  attentionCost: string;
  risk: string;
  minimalVerification: string[];
  suggestedAction: string;
}

export interface FrictionFeed {
  scannedAt: string;
  readOnly: true;
  windowDays: number;
  staleAfterMinutes: number;
  candidates: FrictionCandidate[];
}

export interface FrictionScanOptions {
  now?: Date;
  staleAfterMinutes?: number;
  windowDays?: number;
  minRepeats?: number;
  maxEvidence?: number;
}

const KIND_ORDER: Record<FrictionKind, number> = { source_receipt_unresolved: 1, reply_outbox_stuck: 2, held_unreleased: 3, repeated_fallback: 4, repeated_ignore: 5 };

type FallbackCategory = 'attn_unready' | 'frame_unready' | 'outcome_unjudged';

const LEGACY_ATTN_UNAVAILABLE = 'A_attn unavailable: judge/prepare not configured';
const LEGACY_BOOTSTRAP_FRAME = 'A_attn unavailable: first-run frame not defined';
const UNREADY_REASONS = new Set([ATTN_UNAVAILABLE_REASON, LEGACY_ATTN_UNAVAILABLE]);
const FRAME_REASONS = new Set([BOOTSTRAP_FRAME_REASON, LEGACY_BOOTSTRAP_FRAME]);

/** Classify a final allocation reason; current and legacy forms are both recognized exactly (no substring matching). */
function fallbackCategory(reason: string): FallbackCategory | undefined {
  if (UNREADY_REASONS.has(reason)) return 'attn_unready';
  if (FRAME_REASONS.has(reason)) return 'frame_unready';
  if (reason === 'outcome unjudged: present for human') return 'outcome_unjudged';
  return undefined;
}

function pos(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function bounded<T>(items: T[], max: number): T[] {
  return items.slice(0, Math.max(1, max));
}

type Timed = { at: string; ms: number };

function earliestLatest(items: Array<Timed & { evidence: string }>): { firstAt: string; lastAt: string; evidence: string[] } | undefined {
  if (items.length === 0) return undefined;
  let first = items[0];
  let last = items[0];
  for (const item of items) {
    if (item.ms < first.ms) first = item;
    if (item.ms > last.ms) last = item;
  }
  return { firstAt: iso(first.ms), lastAt: iso(last.ms), evidence: items.map(item => item.evidence) };
}

/**
 * Read-only Attention/Friction Feed. Deterministic rules over the ledger; no Frame, policy, source state or
 * ledger writes. It gathers candidates for a later Friction Card/review; it does not auto-fix or auto-retry.
 */
export function scanFrictionFeed(events: LedgerEvent[], options: FrictionScanOptions = {}): FrictionFeed {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const staleMs = pos(options.staleAfterMinutes, 30) * 60_000;
  const windowDays = pos(options.windowDays, 7);
  const windowStart = nowMs - windowDays * 86_400_000;
  const minRepeats = Math.max(2, Math.floor(pos(options.minRepeats, 3)));
  const maxEvidence = Math.max(1, Math.floor(pos(options.maxEvidence, 5)));
  const requests = new Map<string, { source: string; cls: string }>();
  const resolutions = new Map<string, { requestId: string; capability: string; status: string; at: string; ms: number }>();
  const dshReplies = new Map<string, { state: string; at: string; ms: number; itemId: string }>();
  const claudeReplies = new Map<string, { state: string; at: string; ms: number; itemId: string }>();
  const held = new Map<string, { reason: string; at: string; ms: number; released: boolean }>();
  const latestAllocations = new Map<string, { requestId: string; at: string; ms: number; reason: string }>();
  const ignores: Array<{ at: string; ms: number; requestId: string }> = [];
  for (const event of events) {
    const at = (event as { at?: string }).at;
    const ms = typeof at === 'string' ? Date.parse(at) : NaN;
    if (event.kind === 'request_received') {
      requests.set(event.request.id, { source: event.request.source, cls: event.request.class });
    } else if (event.kind === 'resolution') {
      if (typeof at !== 'string' || !Number.isFinite(ms)) continue;
      const r = event.resolution;
      // Latest outcome for the same request+capability wins; a later successful retry resolves an earlier failure.
      resolutions.set(r.capability + '|' + r.requestId, { requestId: r.requestId, capability: r.capability, status: r.status, at, ms });
    } else if (event.kind === 'dsh_reply') {
      if (typeof at !== 'string' || !Number.isFinite(ms)) continue;
      dshReplies.set(event.reply.replyId, { state: event.reply.state, at, ms, itemId: event.reply.itemId });
    } else if (event.kind === 'claude_reply') {
      if (typeof at !== 'string' || !Number.isFinite(ms)) continue;
      claudeReplies.set(event.reply.replyId, { state: event.reply.state, at, ms, itemId: event.reply.itemId });
    } else if (event.kind === 'held') {
      if (typeof at !== 'string' || !Number.isFinite(ms)) continue;
      held.set(event.requestId, { reason: event.reason, at, ms, released: false });
    } else if (event.kind === 'held_release' || event.kind === 'held_archive') {
      const item = held.get(event.requestId);
      if (item) item.released = true;
    } else if (event.kind === 'archive') {
      for (const id of event.requestIds) { const item = held.get(id); if (item) item.released = true; }
    } else if (event.kind === 'allocation') {
      if (typeof at !== 'string' || !Number.isFinite(ms)) continue;
      const reason = event.allocation.reason ?? '';
      // A request's latest allocation is its current state. Earlier allocations (e.g. the synchronous
      // pre-judge "present for human" record) are superseded and must not be counted as fallbacks.
      for (const requestId of event.allocation.requestIds) latestAllocations.set(requestId, { requestId, at, ms, reason });
    } else if (event.kind === 'ignore') {
      if (typeof at !== 'string' || !Number.isFinite(ms)) continue;
      ignores.push({ at, ms, requestId: event.requestId });
    }
  }
  const candidates: FrictionCandidate[] = [];

  // 1) Source writeback receipts that never reached a proven outcome.
  const receiptGroups = new Map<string, Array<Timed & { evidence: string }>>();
  for (const r of resolutions.values()) {
    if (r.capability === BRIDGE_CHOICE_CAPABILITY) continue;
    const needsCandidate = (r.status === 'submitted' && nowMs - r.ms >= staleMs) || (['failed', 'timeout', 'unavailable'].includes(r.status) && r.ms >= windowStart);
    if (!needsCandidate) continue;
    const key = r.capability + '|' + r.status;
    const group = receiptGroups.get(key) ?? [];
    group.push({ at: r.at, ms: r.ms, evidence: 'resolution ' + r.requestId + ' · ' + r.capability + ' · ' + r.status + ' · ' + r.at });
    receiptGroups.set(key, group);
  }
  for (const [key, items] of receiptGroups) {
    const [capability, status] = key.split('|');
    const range = earliestLatest(items)!;
    candidates.push({
      id: 'friction:receipt:' + capability + ':' + status,
      kind: 'source_receipt_unresolved',
      title: '来源写回回执未闭合：' + capability + ' / ' + status,
      frequency: items.length,
      firstAt: range.firstAt,
      lastAt: range.lastAt,
      evidence: bounded(range.evidence, maxEvidence),
      attentionCost: '至少一次人工核对来源端状态/重试决策（未测量；用真实 Friction Card 补基线）',
      risk: 'submitted/timeout/failed 未被确认时，不能当作来源成功；本地记录可能掩盖缺失回执',
      minimalVerification: ['核对来源原生线程/请求的真实回执', '确认缺失时保留未确认状态，不自动重试、不伪造成功'],
      suggestedAction: '形成 Friction Card 候选；由来源侧核对或重新授权后再处理',
    });
  }

  // 2) Durable reply outboxes that have a non-terminal latest state.
  const replyGroups = new Map<string, Array<Timed & { evidence: string }>>();
  const addReply = (source: string, states: string[], replies: Map<string, { state: string; at: string; ms: number; itemId: string }>) => {
    for (const [replyId, r] of replies) {
      if (!states.includes(r.state)) continue;
      if (nowMs - r.ms < staleMs || r.ms < windowStart) continue;
      const key = source + '|' + r.state;
      const group = replyGroups.get(key) ?? [];
      group.push({ at: r.at, ms: r.ms, evidence: source + ' reply ' + replyId + ' · item ' + r.itemId + ' · ' + r.state + ' · ' + r.at });
      replyGroups.set(key, group);
    }
  };
  addReply('dsh', ['submitted', 'accepted'], dshReplies);
  addReply('claude', ['submitting', 'running'], claudeReplies);
  for (const [key, items] of replyGroups) {
    const [source, state] = key.split('|');
    const range = earliestLatest(items)!;
    candidates.push({
      id: 'friction:reply:' + source + ':' + state,
      kind: 'reply_outbox_stuck',
      title: '回复 outbox 长时间未终态：' + source + ' / ' + state,
      frequency: items.length,
      firstAt: range.firstAt,
      lastAt: range.lastAt,
      evidence: bounded(range.evidence, maxEvidence),
      attentionCost: '需要人工查看回复是否已到来源端/是否需要重新决策（未测量）',
      risk: '回复可能未送达或结果未确认；在终态前不能宣称回复成功，重新发送也可能重复',
      minimalVerification: ['核对来源端线程/会话中的实际回复与回执', '保留非终态记录；不自动重发'],
      suggestedAction: '形成 Friction Card 候选；核对来源最终回执或走明确的重试/取消流程',
    });
  }

  // 3) Held items that were never released or archived.
  const heldGroups = new Map<string, Array<Timed & { evidence: string }>>();
  for (const [requestId, item] of held) {
    if (item.released || nowMs - item.ms < staleMs || item.ms < windowStart) continue;
    const group = heldGroups.get(item.reason) ?? [];
    group.push({ at: item.at, ms: item.ms, evidence: 'held request ' + requestId + ' · ' + item.reason + ' · ' + item.at });
    heldGroups.set(item.reason, group);
  }
  for (const [reason, items] of heldGroups) {
    const range = earliestLatest(items)!;
    candidates.push({
      id: 'friction:held:' + reason,
      kind: 'held_unreleased',
      title: '暂存未处理：' + reason,
      frequency: items.length,
      firstAt: range.firstAt,
      lastAt: range.lastAt,
      evidence: bounded(range.evidence, maxEvidence),
      attentionCost: '需要明确释放/归档或补足就绪条件；积压会增加再入成本',
      risk: '源事件已暂存但未进入注意力面；可能被误当作已处理或长期遗忘',
      minimalVerification: ['在 Hozo held 队列核对每项决定：释放、归档或等待就绪'],
      suggestedAction: '按 held 流程处理；不伪造来源动作或自动释放',
    });
  }

  // 4) Repeated final fallbacks to a human inside the window. Only each request's latest allocation counts.
  const fallbackGroups = new Map<FallbackCategory, Array<Timed & { evidence: string }>>();
  for (const item of latestAllocations.values()) {
    if (item.ms < windowStart) continue;
    const category = fallbackCategory(item.reason);
    if (!category) continue;
    const group = fallbackGroups.get(category) ?? [];
    group.push({ at: item.at, ms: item.ms, evidence: 'allocation request ' + item.requestId + ' · ' + category + ' · ' + item.reason + ' · ' + item.at });
    fallbackGroups.set(category, group);
  }
  const fallbackLabels: Record<FallbackCategory, { title: string; verification: string[] }> = {
    attn_unready: {
      title: '反复的模型未就绪回退（Judge/Prepare 未配置）',
      verification: ['核对 attentionModelReadiness / 模型配置与 judge spans', '确认回退是否同一根因；修复后比较窗口内回退次数'],
    },
    frame_unready: {
      title: '反复的 Frame 未定义回退（首装 Frame 未定义）',
      verification: ['核对是否仍是首装/占位 Frame', '确认 Frame 定义后比较窗口内回退次数'],
    },
    outcome_unjudged: {
      title: '反复的 outcome 未判定回退（present for human）',
      verification: ['核对 judge spans 是否在最终分配前完成/失败', '修复 judge 后比较窗口内最终回退次数'],
    },
  };
  for (const [category, items] of fallbackGroups) {
    if (items.length < minRepeats) continue;
    const range = earliestLatest(items)!;
    const label = fallbackLabels[category];
    candidates.push({
      id: 'friction:fallback:' + category,
      kind: 'repeated_fallback',
      title: label.title,
      frequency: items.length,
      firstAt: range.firstAt,
      lastAt: range.lastAt,
      evidence: bounded(range.evidence, maxEvidence),
      attentionCost: '每次回退都把判断交给人；重复出现消耗人的注意力（未测量；用 Friction Card 补基线）',
      risk: '模型/Frame 未就绪或 outcome 未被最终判定时，人变成分类器；不能把回退当正常吸收',
      minimalVerification: label.verification,
      suggestedAction: '形成 Friction Card/自动化候选（就绪配置、Frame 定义或 judge 修复）；不自动改来源/Frame 权限',
    });
  }

  // 5) Repeated human ignores of the same source/class in the window.
  const ignoreGroups = new Map<string, Array<Timed & { evidence: string }>>();
  for (const ignore of ignores) {
    if (ignore.ms < windowStart) continue;
    const request = requests.get(ignore.requestId);
    if (!request) continue;
    const key = request.source + '|' + request.cls;
    const group = ignoreGroups.get(key) ?? [];
    group.push({ at: ignore.at, ms: ignore.ms, evidence: 'ignore request ' + ignore.requestId + ' · ' + request.source + '/' + request.cls + ' · ' + ignore.at });
    ignoreGroups.set(key, group);
  }
  for (const [key, items] of ignoreGroups) {
    if (items.length < minRepeats) continue;
    const [source, cls] = key.split('|');
    const range = earliestLatest(items)!;
    candidates.push({
      id: 'friction:ignore:' + source + ':' + cls,
      kind: 'repeated_ignore',
      title: '重复忽略同类申请：' + source + ' / ' + cls,
      frequency: items.length,
      firstAt: range.firstAt,
      lastAt: range.lastAt,
      evidence: bounded(range.evidence, maxEvidence),
      attentionCost: '重复申请反复占用判断；每次忽略都有再入/恢复成本（未测量）',
      risk: '同类申请持续产生但被人忽略，可能是来源噪音/形式或分配规则不匹配',
      minimalVerification: ['抽样核对被忽略请求的共同原因与来源/形式', '用前后基线验证规则或来源侧修改是否减少重复'],
      suggestedAction: '形成 Friction Card 候选；修改来源/分配/自动化需在 owner 边界内确认',
    });
  }

  candidates.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.lastAt.localeCompare(a.lastAt) || a.id.localeCompare(b.id));
  return { scannedAt: now.toISOString(), readOnly: true, windowDays, staleAfterMinutes: staleMs / 60_000, candidates };
}

export function renderFrictionFeed(feed: FrictionFeed): string {
  const lines = ['Hozo Attention/Friction Feed（只读候选） · ' + feed.candidates.length + ' candidate(s) · window ' + feed.windowDays + 'd · stale ' + feed.staleAfterMinutes + 'm'];
  if (feed.candidates.length === 0) lines.push('当前窗口内没有候选。');
  for (const c of feed.candidates) {
    lines.push('', '[' + c.kind + '] ' + c.title, '  frequency: ' + c.frequency + ' · first ' + c.firstAt + ' · last ' + c.lastAt, '  evidence: ' + c.evidence.join(' | '), '  attention cost: ' + c.attentionCost, '  risk: ' + c.risk, '  minimal verification: ' + c.minimalVerification.join(' | '), '  suggested: ' + c.suggestedAction);
  }
  return lines.join('\n');
}

/** Persist the derived feed atomically. This is a disposable state view, never a ledger/policy/source write. */
export function writeFrictionFeed(feed: FrictionFeed, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeTextAtomic(path, JSON.stringify(feed, null, 2) + '\n');
}
