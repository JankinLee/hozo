import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ledger } from '../infrastructure/ledger.js';
import { renderBridge } from '../application/bridge.js';
import { summarize } from '../core/metrics.js';
import { loadSources } from '../infrastructure/sources.js';
import { computeSpend } from '../core/budget.js';
import { frameReference, loadFrame } from '../application/frame.js';
import { allocationDeliveryState } from '../core/delivery-window.js';
import { terminalStates } from '../core/terminal-state.js';
import type { Allocation, Frame, JudgeSnapshot, LedgerEvent } from '../core/types.js';
import { normalizeClaimAssessment } from '../core/claim-assessment.js';
import { isDeliverableAccept, isLegacyAbsorb, isNoAttention } from '../core/allocation-semantics.js';
import { activeLedgerEvents, archivedRequestIds, distinctRequestReceipts, unitMembers } from '../core/archive.js';
import { dshHome, dshPluginInstalled, dshPluginTarget, dshRegisteredProfiles } from '../adapters/integrations/dsh.js';
import { activeDomain, framePath as defaultFramePath, heartbeatPath as defaultHeartbeatPath, sourcesStatusPath, stateDir } from '../infrastructure/home.js';
import { GENERAL_FRAME_PRESET, frameProvenance, generalFrameDefaults, isBootstrapFrame } from '../application/bootstrap.js';
import { frameCapabilityView } from '../core/capability-grants.js';
import { cutCardNote, cutIntegrityIssues, resolveDistinction } from '../core/distinction.js';
import { buildSurfaceContext, classifySurfaceUnit, isLocalYmd, localYmd, type SurfaceBucket } from '../core/surface-state.js';
import { heldFrameCheck, heldState } from '../application/held.js';
import { isAttnUnavailableReason } from '../core/model-readiness.js';
import { readSelfUse, selfUseStatus } from '../application/selfuse.js';
import { hozoVersion } from '../infrastructure/version.js';
import { readJudgeSpans, summarizeJudgeSpans } from '../infrastructure/spans.js';
import { attentionStageStatus } from '../../model.js';
import { attentionModelReadiness, attentionReadinessForFrame } from '../application/model-readiness.js';
import { configSourceCandidates, defaultConfigPath, envSourceCandidates, resolvedConfigSource } from '../../config/loader.js';
import type { DshApprovalBroker, PendingActionView } from '../adapters/approval-bridge.js';
import { BRIDGE_CHOICE_CAPABILITY, bridgeChoiceViewMap } from '../application/bridge-choice.js';
import { AGENTOS_DECISION_HANDOFF, AGENTOS_DECISION_UNSUPPORTED_REASON, agentosInterruptedRequests } from '../adapters/agentos-decision.js';
import { authorityLabel, authorityLabelEn, reasonLabel, reasonLabelEn, resolutionAuthorityLabel, resolutionAuthorityLabelEn } from '../application/reason-label.js';
import { dshReplyView, latestDshReplyByItem } from '../adapters/replies/dsh-reply.js';
import { claudeReplyView, isClaudeReplyableRequest, isRetryableClaudeReply, latestClaudeReplyByItem } from '../adapters/replies/claude-reply.js';
import { codexReplyView, isRetryableCodexReply, latestCodexReplyByItem } from '../adapters/replies/codex-reply.js';
import { sourceCapabilitiesView, type SourceCapabilityDiscoveryOptions } from '../application/source-capabilities.js';
import { codexDaemonControlSocketPresent } from '../adapters/integrations/codex-app-server-websocket.js';
import { CODEX_SOURCE_DECISION_CAPABILITIES, isCodexTerminalResolution } from '../core/codex-approval-outcomes.js';
import type { CodexIntegrationStatus } from '../adapters/integrations/codex-app-server-attach.js';

// Read models and preference helpers extracted from ui.ts (E5 stage 2).
// No HTTP handlers here: startUiServer stays in ui.ts and re-exports the public surface.

export const SURFACE_BUCKETS: SurfaceBucket[] = ['focus', 'glance', 'upcoming', 'missed', 'pausedByHozo', 'deferredByUser', 'digest', 'technical', 'handled', 'closed', 'needsRepair'];

const SURFACE_GROUP_META: Record<SurfaceBucket, { title: string; hint: string }> = {
  focus: { title: '接下来', hint: '当前窗内要你现在处理' },
  glance: { title: '速览', hint: '当前窗内的轻量速览' },
  upcoming: { title: '已排期', hint: '已接受，到窗口时会出现' },
  missed: { title: '已过期', hint: '窗口已过，仍等你处理或归档' },
  pausedByHozo: { title: '已延后', hint: '来源：Hozo；有明确返回条件时会回来' },
  deferredByUser: { title: '已延后', hint: '来源：你；按你指定的条件返回' },
  digest: { title: '无需关注', hint: '不需要你的注意力，只读记录' },
  technical: { title: '异常记录', hint: '机器/代理错误等只读异常，不算你的待办' },
  handled: { title: '已结束', hint: 'Hozo 已处理/拒绝的终态（含来源回执属性）' },
  closed: { title: '已结束', hint: '已结束的历史记录' },
  needsRepair: { title: '异常记录', hint: '记录不完整，只读审计' },
};

export interface FrameGoalView { id: string; text: string; doneWhen: string; }

/** User-facing Goal list: only complete goal objects are shown; malformed entries cannot become empty cards. */
export function frameGoalViews(goals: unknown): FrameGoalView[] {
  return (Array.isArray(goals) ? goals : []).map((g: any) => ({
    id: g && typeof g === 'object' && typeof g.id === 'string' ? g.id : '',
    text: g && typeof g === 'object' && typeof g.text === 'string' ? g.text : '',
    doneWhen: g && typeof g === 'object' && typeof g.doneWhen === 'string' ? g.doneWhen : '',
  })).filter(g => g.text.trim().length > 0 && g.doneWhen.trim().length > 0);
}

function latestAllocations(events: LedgerEvent[]): Map<string, Allocation> {
  const latest = new Map<string, Allocation>();
  for (const e of events) {
    if (e.kind !== 'allocation') continue;
    const id = e.allocation.requestIds[0];
    if (!id) continue;
    const previous = latest.get(id);
    if (!previous || (e.allocation.revision ?? 0) >= (previous.revision ?? 0)) latest.set(id, e.allocation);
  }
  return latest;
}

/** A verified source receipt needs a succeeded resolution (and allowed authority for an a_attn action). */
function confirmedReceipt(r: any): boolean {
  return !!(r && r.status === 'succeeded' && r.receipt && typeof r.receipt.outcome === 'string' && r.receipt.outcome && (r.by !== 'a_attn' || r.authorization?.allowed === true));
}

/** Result label is the recorded outcome; autonomy capability is authority, never the result. */
function handledResultLabel(a: Allocation, r: any): string {
  if (r && r.by === 'a_attn' && r.status === 'succeeded' && r.authorization?.capability === 'm10.source_return') return '已打回';
  if (r && r.capability === BRIDGE_CHOICE_CAPABILITY && r.status === 'submitted') return '已选择';
  if (r && r.by === 'a_attn' && r.status === 'succeeded' && r.authorization?.allowed === true) {
    return confirmedReceipt(r) ? '已代行' : '已提交';
  }
  if (a.disposition === 'return') return '已打回';
  if (a.disposition === 'reject') return '已拒绝';
  if (a.autonomy?.capability === 'reject_pseudo') return '已打回';
  return '本地记录（历史）';
}

/** Evidence-backed Hozo handle annotation; never a new bucket or an authority substitute. */
function hozoHandle(a: Allocation, r: any): { zh: string; en: string } | undefined {
  if (r && r.by === 'a_attn' && r.status === 'succeeded' && r.authorization?.capability === 'm10.source_return') {
    return { zh: '打回（M10 依据不足）', en: 'Returned (M10 insufficient grounds)' };
  }
  if (r && r.by === 'a_attn' && r.status === 'succeeded' && r.authorization?.allowed === true) {
    if (confirmedReceipt(r)) return { zh: '有界代行', en: 'Bounded act' };
    return { zh: '来源未确认', en: 'Source unconfirmed' };
  }
  if (a.disposition === 'return') return { zh: '打回', en: 'Returned' };
  if (a.disposition === 'reject') return { zh: 'Frame 硬边界拒绝', en: 'Frame boundary reject' };
  if (isNoAttention(a)) {
    if (a.autonomy?.allowed === true && a.autonomy.capability === 'self_heal') return { zh: '自愈决策（仅本地）', en: 'Self-heal decision (local)' };
    if (a.autonomy?.allowed === true && a.autonomy.capability === 'low_risk_decide') return { zh: '本地代决', en: 'Low-risk local decision' };
    if (isLegacyAbsorb(a)) return { zh: '历史本地记录', en: 'Legacy local record' };
    return { zh: '无需关注', en: 'No attention needed' };
  }
  if (a.disposition === 'accept') return { zh: '分配', en: 'Allocation' };
  return undefined;
}

function upcomingWindowLabel(a: Allocation, ds: any, frame: Frame | undefined, now: Date): string | undefined {
  if (ds && ds.kind === 'scheduled' && ds.windowLabel && ds.windowLabel !== 'next window') return ds.windowLabel;
  const dated = typeof a.windowDate === 'string' && isLocalYmd(a.windowDate);
  const futureDate = dated && a.windowDate! > localYmd(now);
  if (dated) {
    // A valid dated promise must name that date; never substitute a date-less "next window" label,
    // and never promise a glance window to form=now (delivery-window excludes those).
    const w = frame?.windows?.find(x => x.id === a.windowId && (a.form !== 'now' || x.depth !== 'glance'));
    if (w) return w.id + ' ' + a.windowDate + ' ' + w.start + '–' + w.end;
    if (futureDate) return a.windowDate;
  }
  if (a.form === 'now' && frame) {
    // delivery-window.ts excludes glance windows for form=now; never promise a glance window here.
    const nw = nextFrameWindow(frame, now, true);
    if (nw) return nw.label + ' · ' + nw.id;
  }
  return undefined;
}

function buildSurfaceItems(ledger: Ledger, frame?: Frame, now = new Date()): any[] {
  const events = ledger.all();
  const archived = archivedRequestIds(events);
  const requestById = new Map<string, any>();
  const preparedById = new Map<string, any>();
  const escapesById = new Map<string, any[]>();
  const actedIds = new Set<string>();
  for (const e of events) {
    if (e.kind === 'request_received') requestById.set(e.request.id, e.request);
    else if (e.kind === 'prepared') preparedById.set(e.requestId, e.prepared);
    else if (e.kind === 'escapes') escapesById.set(e.requestId, e.hits);
    else if (e.kind === 'acted') actedIds.add(e.requestId);
  }
  const ctx = buildSurfaceContext(events, frame, now);
  const held = heldState(events);
  const latest = latestAllocations(events);
  const latestJudgeByRequest = new Map<string, { index: number; judged: JudgeSnapshot }>();
  events.forEach((e, i) => { if (e.kind === 'judge') latestJudgeByRequest.set(e.requestId, { index: i, judged: e.judged }); });
  // Held/legacy rows A_hozo could not advance become visible anomaly records instead of staying hidden.
  const needsRepairIds = new Set<string>();
  {
    const lastAllocIndex = new Map<string, number>();
    const lastTransition = new Map<string, { index: number; outcome: string }>();
    events.forEach((e, i) => {
      if (e.kind === 'allocation') { const id = e.allocation.requestIds[0]; if (id) lastAllocIndex.set(id, i); }
      else if (e.kind === 'held_transition') lastTransition.set(e.requestId, { index: i, outcome: e.outcome });
    });
    for (const [id, t] of lastTransition) {
      if (t.outcome !== 'needs_repair' && t.outcome !== 'legacy_source_blocked') continue;
      if (t.index > (lastAllocIndex.get(id) ?? -1)) needsRepairIds.add(id);
    }
  }
  // R16 merge-alias map: a Stop and its transcript end_turn may be folded into ONE allocation unit
  // (requestIds[1..] / mergedFrom are aliases of the anchor). Stale detection must compare units,
  // never raw request ids (otherwise the newest alias falsely marks its own anchor as older).
  const aliasToAnchor = new Map<string, string>();
  for (const a of latest.values()) {
    const anchor = a.requestIds[0];
    if (!anchor) continue;
    aliasToAnchor.set(anchor, anchor);
    for (const id of a.requestIds) aliasToAnchor.set(id, anchor);
    for (const id of a.mergedFrom ?? []) aliasToAnchor.set(id, anchor);
  }
  const aliases = new Set<string>();
  for (const a of latest.values()) {
    for (const alias of a.requestIds.slice(1)) aliases.add(alias);
    for (const alias of a.mergedFrom ?? []) aliases.add(alias);
  }
  const items: any[] = [];
  for (const [id, a] of latest) {
    if (held.ids.has(id)) continue;
    if (needsRepairIds.has(id) && isAttnUnavailableReason(a.reason)) continue;
    const members = unitMembers(a);
    const activeMembers = members.filter(m => !archived.has(m));
    if (members.length > 0 && activeMembers.length === 0) continue;
    // Archive must not split a merged unit; this remap is a defensive projection for legacy/partial data.
    const displayId = activeMembers.length > 0 && !activeMembers.includes(id) ? activeMembers[0] : id;
    const remapped = displayId !== id;
    const request = requestById.get(displayId) ?? requestById.get(id);
    const classRequest = requestById.get(id) ?? request;
    const cls = classifySurfaceUnit({ id, allocation: a, request: classRequest }, ctx);
    const resolved = remapped ? { ok: false as const, error: 'archived anchor' } : resolveDistinction(a, id, ctx.distinctions);
    const distinction = resolved.ok ? resolved.distinction : undefined;
    const latestJudge = [id, displayId, ...members]
      .map(m => latestJudgeByRequest.get(m))
      .filter((x): x is { index: number; judged: JudgeSnapshot } => !!x)
      .sort((x, y) => y.index - x.index)[0]?.judged;
    // Latest judge wins; a legacy/missing claim projects nothing (never reuse a stale one). Evidence-backed
    // bases are re-verified against the current unit's own request source text; unsupported refs downgrade.
    const claimJudge = latestJudge ?? distinction?.judge;
    const claimSourceRequests = [...new Set([request, requestById.get(id), ...members.map(m => requestById.get(m))].filter(Boolean))];
    const claimAssessment = claimJudge ? normalizeClaimAssessment(claimJudge.claimAssessment, claimSourceRequests) : undefined;
    const lastResolution = ctx.latestResolution.get(id);
    const marks: string[] = [];
    for (const e of events) {
      if ((e.kind === 'delivery' && !e.windowArrival) || e.kind === 'acted' || e.kind === 'defer' || e.kind === 'resurface') {
        if (e.requestId === id) marks.push(e.kind + '@' + e.at);
      }
    }
    const reentry = marks.length > 0 ? marks.slice(-2).join(' · ') : undefined;
    const decidedMs = Date.parse(a.decidedAt);
    const item: any = {
      id,
      bucket: cls.bucket,
      allocation: a,
      request,
      archiveTargetId: displayId,
      ...(remapped ? { activeMemberId: displayId, replySuppressed: true } : {}),
      prepared: remapped ? undefined : preparedById.get(id),
      distinction,
      deliveryState: cls.deliveryState,
      wasShown: cls.wasShown,
      cutNote: distinction ? cutCardNote(distinction) : '',
      bridge: request && !remapped ? renderBridge(request, a, { design: '—', reentry, escapes: escapesById.get(id) ?? [] }) : '',
      lastResolution: remapped ? undefined : lastResolution,
      m10: a.decision?.assessment,
      decisionIntent: a.decision?.intent,
      m10Mode: a.decision?.m10Mode,
      urgentBasis: a.urgentBasis,
      summary: request?.summary ?? id,
      reason: a.reason,
      reasonLabel: reasonLabel(a.reason),
      reasonLabelEn: reasonLabelEn(a.reason),
      authorityLabel: authorityLabel(a),
      authorityLabelEn: authorityLabelEn(a),
      ageHours: Number.isFinite(decidedMs) ? Math.max(0, (now.getTime() - decidedMs) / 3_600_000) : undefined,
    };
    if (claimAssessment) item.claimAssessment = claimAssessment;
    if (!item.deliveryState && (a.form === 'now' || a.form === 'batch' || a.form === 'defer')) {
      item.deliveryState = allocationDeliveryState(a, frame, now, ctx.terminalWithoutInvalidAattn.get(id) === 'open');
    }
    if (cls.bucket === 'pausedByHozo') item.debtReviewOver = item.ageHours != null && item.ageHours > 72;
    if (cls.repairReason) item.repairReason = cls.repairReason;
    if (cls.bucket === 'handled') {
      item.outcome = a.disposition;
      item.resultLabel = handledResultLabel(a, lastResolution);
      item.receiptConfirmed = confirmedReceipt(lastResolution);
      if (lastResolution && !item.receiptConfirmed) item.receiptUnconfirmed = true;
      // 已代行 is authorized by the resolution record; allocation.autonomy is not its authority.
      if (item.resultLabel === '已代行' && lastResolution?.authorization) {
        item.authorityLabel = resolutionAuthorityLabel(lastResolution.authorization);
        item.authorityLabelEn = resolutionAuthorityLabelEn(lastResolution.authorization);
      }
    }
    const handle = hozoHandle(a, lastResolution);
    if (handle) { item.hozoHandle = handle.zh; item.hozoHandleEn = handle.en; }
    if (cls.bucket === 'pausedByHozo') item.deferSource = 'hozo';
    else if (cls.bucket === 'deferredByUser') item.deferSource = 'user';
    if (cls.bucket === 'closed') {
      const bridgeChoice = lastResolution?.capability === BRIDGE_CHOICE_CAPABILITY && lastResolution.status === 'submitted';
      const t = ctx.terminalWithoutInvalidAattn.get(id);
      item.closedKind = t === 'ignored' ? 'ignored'
        : t === 'resolved' ? (lastResolution?.by === 'user' ? 'resolved' : 'resolved-unverified')
        : bridgeChoice ? 'bridge-choice'
        : (lastResolution && CODEX_SOURCE_DECISION_CAPABILITIES.includes(lastResolution.capability) && isCodexTerminalResolution(lastResolution)) ? 'source-outcome'
        : actedIds.has(id) ? 'acted'
        : t === 'delivered' ? 'legacy-delivered' : 'legacy-absorbed';
    }
    if (cls.bucket === 'deferredByUser') {
      const deferEv = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'defer' }> => e.kind === 'defer' && e.requestId === id);
      item.deferReason = deferEv?.reason;
      // deferReason is user/API free text. Only the API's exact no-reason default is a known UI code.
      // Never run arbitrary user text through reasonLabel (trim/compound split/code collision).
      if (deferEv?.reason === 'deferred from UI') {
        item.deferReasonLabel = reasonLabel(deferEv.reason);
        item.deferReasonLabelEn = reasonLabelEn(deferEv.reason);
      }
      item.deferUntil = deferEv?.until;
      item.deferAt = deferEv?.at;
      item.deferAgeHours = deferEv?.at && Number.isFinite(Date.parse(deferEv.at)) ? Math.max(0, (now.getTime() - Date.parse(deferEv.at)) / 3_600_000) : undefined;
    }
    if (cls.bucket === 'digest') item.outOfScope = a.reason === 'matches outOfScope';
    if (cls.bucket === 'upcoming') item.whenLabel = upcomingWindowLabel(a, cls.deliveryState, frame, now);
    if (cls.bucket === 'missed') {
      const ds: any = cls.deliveryState;
      if (ds && ds.kind === 'missed' && ds.windowLabel) item.missedWindowLabel = ds.windowLabel;
      else if (a.windowDate) item.missedWindowLabel = a.windowDate;
    }
    items.push(item);
  }
  // Requests that never got an allocation (or are not an alias of an allocated request) must stay visible.
  for (const [id, request] of requestById) {
    const heldTransitionRepair = needsRepairIds.has(id);
    if ((latest.has(id) && !heldTransitionRepair) || aliases.has(id)) continue;
    if (held.ids.has(id)) continue;
    if (archived.has(id)) continue;
    items.push({ id, bucket: 'needsRepair', repairReason: heldTransitionRepair ? 'held-needs-repair' : 'missing-allocation', request, summary: request?.summary ?? id, wasShown: ctx.delivered.has(id) || ctx.surfaced.has(id) });
  }
  // R14: attach the latest durable Hozo→DSH reply state to its card. Only items with a real
  // dsh_reply ledger record get `dshReply`; no capability is invented for other sources.
  const dshReplies = latestDshReplyByItem(events);
  if (dshReplies.size > 0) {
    for (const item of items) {
      const reply = dshReplies.get(item.id);
      if (reply && !item.replySuppressed) item.dshReply = dshReplyView(reply, now.getTime());
    }
  }
  // R16: same card attachment for durable Hozo→Claude CLI replies. Only real ledger records get `claudeReply`.
  const claudeReplies = latestClaudeReplyByItem(events);
  if (claudeReplies.size > 0) {
    for (const item of items) {
      const reply = claudeReplies.get(item.id);
      if (reply && !item.replySuppressed) {
        const view = claudeReplyView(reply, now.getTime());
        item.claudeReply = { ...view, retryable: isRetryableClaudeReply(view) };
      }
    }
  }
  // G1: durable Hozo→Codex app-server reply state. Only real ledger records get `codexReply`.
  const codexReplies = latestCodexReplyByItem(events);
  if (codexReplies.size > 0) {
    for (const item of items) {
      const reply = codexReplies.get(item.id);
      if (reply && !item.replySuppressed) {
        const view = codexReplyView(reply, now.getTime());
        item.codexReply = { ...view, retryable: isRetryableCodexReply(view) };
      }
    }
  }
  // R16: replying any old Claude Stop resumes the session's CURRENT state. Flag every replyable
  // Claude turn that is not the latest Stop for its session so the UI can show an explicit warning.
  const latestClaudeTurnBySession = new Map<string, string>();
  for (const e of events) {
    if (e.kind !== 'request_received' || !isClaudeReplyableRequest(e.request)) continue;
    if (archived.has(e.request.id)) continue;
    const sid = typeof e.request.sourceRef?.sessionId === 'string' ? e.request.sourceRef.sessionId : '';
    const canonical = aliasToAnchor.get(e.request.id) ?? e.request.id;
    if (sid) latestClaudeTurnBySession.set(sid, canonical);
  }
  if (latestClaudeTurnBySession.size > 0) {
    for (const item of items) {
      if (item.replySuppressed || !item.request || !isClaudeReplyableRequest(item.request)) continue;
      const sid = typeof item.request.sourceRef?.sessionId === 'string' ? item.request.sourceRef.sessionId : '';
      const latestId = latestClaudeTurnBySession.get(sid);
      if (latestId) {
        item.claudeReplyLatestItemId = latestId;
        item.claudeReplyStaleForSession = latestId !== (aliasToAnchor.get(item.id) ?? item.id);
      }
    }
  }
  return items;
}

export function surfaceCounts(groups: Array<{ id: string; items: any[] }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const id of SURFACE_BUCKETS) counts[id] = groups.find(g => g.id === id)?.items.length ?? 0;
  counts.dueNow = counts.focus + counts.glance;
  counts.open = counts.focus + counts.glance + counts.upcoming + counts.missed + counts.pausedByHozo + counts.deferredByUser;
  counts.noAction = counts.digest + counts.technical + counts.needsRepair + counts.handled + counts.closed;
  counts.totalRequests = SURFACE_BUCKETS.reduce((sum, id) => sum + counts[id], 0);
  return counts;
}

export function inboxItems(ledger: Ledger, frame?: Frame, now = new Date()) {
  return buildSurfaceItems(ledger, frame, now).filter(i => ['focus', 'glance', 'upcoming', 'missed'].includes(i.bucket));
}

export function listedItems(ledger: Ledger, frame?: Frame) {
  return buildSurfaceItems(ledger, frame, new Date())
    .filter(i => i.bucket === 'digest')
    .map(i => ({ ...i, outOfScope: i.allocation?.reason === 'matches outOfScope' }));
}

export function autoHandledItems(ledger: Ledger) {
  return buildSurfaceItems(ledger, undefined, new Date())
    .filter(i => i.bucket === 'handled')
    .sort((x, y) => String(y.allocation?.decidedAt ?? '').localeCompare(String(x.allocation?.decidedAt ?? '')));
}

export function debtItems(ledger: Ledger, frame?: Frame, now = new Date()) {
  return buildSurfaceItems(ledger, frame, now)
    .filter(i => i.bucket === 'pausedByHozo' || i.bucket === 'deferredByUser')
    // Legacy API age matches the surface row: deferred rows show time since the latest defer.
    .map(i => i.bucket === 'deferredByUser' && i.deferAgeHours != null ? { ...i, ageHours: i.deferAgeHours } : i)
    .sort((a, b) => (b.ageHours ?? 0) - (a.ageHours ?? 0));
}

export function surfacePayload(ledger: Ledger, frame: any, now = new Date()) {
  const items = buildSurfaceItems(ledger, frame ?? undefined, now);
  const sortFor = (id: SurfaceBucket, arr: any[]) => {
    if (id === 'handled' || id === 'closed') return arr.slice().sort((a, b) => String(b.allocation?.decidedAt ?? '').localeCompare(String(a.allocation?.decidedAt ?? '')));
    if (id === 'pausedByHozo') return arr.slice().sort((a, b) => (b.ageHours ?? 0) - (a.ageHours ?? 0));
    // The deferred row displays age since the latest defer, so sort by that same age.
    if (id === 'deferredByUser') return arr.slice().sort((a, b) => (b.deferAgeHours ?? b.ageHours ?? 0) - (a.deferAgeHours ?? a.ageHours ?? 0));
    return arr;
  };
  const groups = SURFACE_BUCKETS.map(id => ({
    id,
    title: SURFACE_GROUP_META[id].title,
    hint: SURFACE_GROUP_META[id].hint,
    items: sortFor(id, items.filter(i => i.bucket === id)),
  }));
  return { at: now.toISOString(), groups, counts: surfaceCounts(groups) };
}




function pendingOnlyItem(ledger: Ledger, id: string, frame: Frame | null | undefined, now: Date): any | undefined {
  const events = ledger.all();
  if (archivedRequestIds(events).has(id)) return undefined;
  let request: any;
  let latest: Allocation | undefined;
  let prepared: any;
  let lastResolution: any;
  let escapes: any[] = [];
  let latestJudge: JudgeSnapshot | undefined;
  const marks: string[] = [];
  const distinctions = new Map<string, any>();
  for (const e of events) {
    if (e.kind === 'request_received' && e.request.id === id) request = e.request;
    if (e.kind === 'judge' && e.requestId === id) latestJudge = e.judged;
    if (e.kind === 'distinction') distinctions.set(e.distinction.id, e.distinction);
    if (e.kind === 'allocation' && e.allocation.requestIds.includes(id)) {
      if (!latest || (e.allocation.revision ?? 0) >= (latest.revision ?? 0)) latest = e.allocation;
    }
    if (e.kind === 'prepared' && e.requestId === id) prepared = e.prepared;
    if (e.kind === 'resolution' && e.resolution.requestId === id) lastResolution = e.resolution;
    if (e.kind === 'escapes' && e.requestId === id) escapes = e.hits;
    if (((e.kind === 'delivery' && !e.windowArrival) || e.kind === 'acted' || e.kind === 'defer' || e.kind === 'resurface') && e.requestId === id) {
      marks.push(e.kind + '@' + e.at);
    }
  }
  if (!latest) return undefined;
  const resolved = resolveDistinction(latest, id, distinctions);
  if (!resolved.ok) return undefined;
  const terminal = terminalStates(events);
  const decidedMs = Date.parse(latest.decidedAt);
  const claimJudge = latestJudge ?? resolved.distinction?.judge;
  const claimAssessment = claimJudge ? normalizeClaimAssessment(claimJudge.claimAssessment, [request]) : undefined;
  return {
    id, bucket: 'focus', allocation: latest, request, prepared, distinction: resolved.distinction,
    ...(claimAssessment ? { claimAssessment } : {}),
    deliveryState: allocationDeliveryState(latest, frame ?? undefined, now, terminal.get(id) === 'open'),
    wasShown: events.some(e => (e.kind === 'delivery' || e.kind === 'surfaced') && e.requestId === id),
    cutNote: resolved.distinction ? cutCardNote(resolved.distinction) : '',
    bridge: request ? renderBridge(request, latest, { design: '—', reentry: marks.length ? marks.slice(-2).join(' · ') : undefined, escapes }) : '',
    lastResolution, outcome: latest.disposition, reason: latest.reason,
    reasonLabel: reasonLabel(latest.reason), reasonLabelEn: reasonLabelEn(latest.reason), authorityLabel: authorityLabel(latest), authorityLabelEn: authorityLabelEn(latest),
    summary: request?.summary ?? id,
    ageHours: Number.isFinite(decidedMs) ? Math.max(0, (now.getTime() - decidedMs) / 3_600_000) : undefined,
  };
}


/**
 * Pending views = live hook broker only (DSH/Claude).
 * AgentOS has no decision writeback interface: its interrupted dispatches never become pending
 * actions; they are exposed read-only via pendingUnavailableViewMap instead.
 */
export function pendingViewMap(broker: DshApprovalBroker | undefined): Map<string, PendingActionView> {
  const views = new Map<string, PendingActionView>();
  for (const id of broker?.pendingIds() ?? []) {
    const view = broker?.view(id);
    if (view) views.set(id, view);
  }
  return views;
}

/**
 * AgentOS decision channel status. harness-os has no public decision endpoint/A2A/webhook/CLI, so
 * this channel is ALWAYS unavailable — env configuration cannot make it live. `enabled` only
 * reports whether the read-only AgentOS source is enabled. `reason` and `handoff` are shown to
 * the user; no env var is read or advertised.
 */
export interface AgentOsChannelStatus {
  id: 'agentos.decision';
  enabled: boolean;
  available: false;
  reason: string;
  handoff: string;
}

export interface PendingUnavailableView {
  capability: 'agentos.decision';
  reason: string;
  handoff: string;
  dispatchId?: string;
}

export function agentosChannelStatus(sourcesPath?: string): AgentOsChannelStatus {
  let enabled = false;
  try { enabled = loadSources(sourcesPath).sources.agentos?.enabled === true; } catch {}
  return {
    id: 'agentos.decision', enabled, available: false,
    reason: AGENTOS_DECISION_UNSUPPORTED_REASON,
    handoff: AGENTOS_DECISION_HANDOFF,
  };
}

/** Read-only handoff notes for interrupted AgentOS dispatches: never a pending action away to be clicked. */
export function pendingUnavailableViewMap(ledger: Ledger, broker: DshApprovalBroker | undefined, channel: AgentOsChannelStatus): Map<string, PendingUnavailableView> {
  const out = new Map<string, PendingUnavailableView>();
  const events = ledger.all();
  const archived = archivedRequestIds(events);
  const brokerIds = new Set(broker?.pendingIds() ?? []);
  for (const request of agentosInterruptedRequests(events)) {
    if (archived.has(request.id)) continue;
    if (brokerIds.has(request.id)) continue;
    out.set(request.id, { capability: 'agentos.decision', reason: channel.reason, handoff: channel.handoff, dispatchId: request.dispatchId });
  }
  return out;
}

/** Attach availability notes to already-built surface items without granting any pendingAction capability. */
export function withPendingUnavailable(surface: any, ledger: Ledger, broker: DshApprovalBroker | undefined, channel: AgentOsChannelStatus): any {
  const unavailable = pendingUnavailableViewMap(ledger, broker, channel);
  if (unavailable.size === 0) return surface;
  for (const group of surface.groups) {
    group.items = group.items.map((item: any) => {
      const note = unavailable.get(item.id);
      return note ? { ...item, pendingUnavailable: note } : item;
    });
  }
  return surface;
}

/**
 * Attach generic-source choice buttons (Source Bridge reply file) only to items that are already
 * due and have no live source-action view. This never promotes a deferred/scheduled request:
 * A_hozo's allocation still decides when it gets the Owner's attention.
 */
export function withBridgeChoiceViews(surface: any, ledger: Ledger, sourcesPath?: string): any {
  const views = bridgeChoiceViewMap(ledger, sourcesPath);
  if (views.size === 0) return surface;
  for (const group of surface.groups) {
    group.items = group.items.map((item: any) => {
      if (item.pendingAction) return item;
      if (!(item.deliveryState && item.deliveryState.due === true)) return item;
      const view = views.get(item.id);
      return view ? { ...item, pendingAction: view } : item;
    });
  }
  return surface;
}

/** Same choice views for the legacy due-item arrays; never applied to scheduled rows. */
export function attachBridgeChoiceToDueItems(items: any[], ledger: Ledger, sourcesPath?: string): any[] {
  const views = bridgeChoiceViewMap(ledger, sourcesPath);
  if (views.size === 0) return items;
  return items.map((item: any) => {
    if (item.pendingAction) return item;
    if (!(item.deliveryState && item.deliveryState.due === true)) return item;
    const view = views.get(item.id);
    return view ? { ...item, pendingAction: view } : item;
  });
}

/** Pending source decisions must stay visible: pull them into focus, including orphans no normal bucket shows. */
export function withPendingInSurface(surface: any, broker: DshApprovalBroker | undefined, ledger: Ledger, frame: Frame | null | undefined, now = new Date()): any {
  const archived = archivedRequestIds(ledger.all());
  const views = new Map([...pendingViewMap(broker)].filter(([id]) => !archived.has(id)));
  if (views.size === 0) return surface;
  const focus = surface.groups.find((g: any) => g.id === 'focus');
  const originallyShown = new Set<string>(surface.groups.flatMap((g: any) => g.items.map((i: any) => i.id)));
  const promoted: any[] = [];
  for (const group of surface.groups) {
    const kept: any[] = [];
    for (const item of group.items) {
      const pendingAction = views.get(item.id);
      if (pendingAction && group.id !== 'focus') {
        // Rebuild a full focus item from ledger: debt/autoHandled rows have no deliveryState.
        const full = pendingOnlyItem(ledger, item.id, frame, now) ?? item;
        promoted.push({ ...full, bucket: 'focus', promotedFrom: group.id, pendingAction });
      } else {
        kept.push(pendingAction ? { ...item, pendingAction } : item);
      }
    }
    group.items = kept;
  }
  for (const [id, pendingAction] of views) {
    if (originallyShown.has(id)) continue;
    const item = pendingOnlyItem(ledger, id, frame, now);
    if (pendingAction && item) promoted.push({ ...item, bucket: 'focus', pendingAction });
  }
  if (focus && promoted.length) focus.items = [...promoted, ...focus.items];
  if (surface.groups) surface.counts = surfaceCounts(surface.groups);
  return surface;
}

export function readHeartbeat(path: string): any {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export function nextFrameWindow(frame: any, now: Date, excludeGlance = false): any {
  const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const shortDays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  for (let offset = 0; offset < 14; offset++) {
    const d = new Date(now);
    d.setDate(d.getDate() + offset);
    const day = dayNames[d.getDay()];
    const hhmm = offset === 0
      ? String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0')
      : '00:00';
    const candidates = frame.windows.filter((w: any) =>
      (!excludeGlance || w.depth !== 'glance') &&
      (!w.days || w.days.length === 0 || w.days.includes(day) || w.days.includes('all')) && w.end > hhmm)
      .slice().sort((a: any, b: any) => String(a.start).localeCompare(String(b.start)));
    const win = candidates[0];
    if (win) {
      const relativeLabel = offset === 0 ? '今天' : offset === 1 ? '明天' : shortDays[d.getDay()];
      return {
        ...win,
        date: d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'),
        offsetDays: offset,
        active: offset === 0 && win.start <= hhmm && win.end > hhmm,
        relativeLabel,
        label: relativeLabel + ' ' + win.start + '–' + win.end,
      };
    }
  }
  return null;
}


/** Next strictly-future deep/medium window start (local time), used as the Defer return promise. */
export function nextWindowStartAfter(frame: any, now: Date): string | undefined {
  const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  // Two weeks: a weekly window that already started today must still find its next occurrence.
  for (let offset = 0; offset < 14; offset++) {
    const d = new Date(now);
    d.setDate(d.getDate() + offset);
    const day = dayNames[d.getDay()];
    const candidates = (frame.windows || []).filter((w: any) =>
      w.depth !== 'glance' &&
      (!w.days || w.days.length === 0 || w.days.includes(day) || w.days.includes('all'))
    ).slice().sort((a: any, b: any) => String(a.start).localeCompare(String(b.start)));
    for (const w of candidates) {
      const m = /^(\d{1,2}):(\d{2})$/.exec(String(w.start || ''));
      if (!m) continue;
      const dt = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number(m[1]), Number(m[2]), 0, 0);
      if (dt.getTime() > now.getTime()) return dt.toISOString();
    }
  }
  return undefined;
}

type RawStage = { provider?: string; name?: string; baseURL?: string; apiKey?: string };

function rawAttentionConfig(): Record<string, RawStage> {
  try {
    const file = defaultConfigPath();
    if (!existsSync(file)) return {};
    const raw = JSON.parse(readFileSync(file, "utf8")) as { attention?: Record<string, RawStage> };
    return raw.attention ?? {};
  } catch {
    return {};
  }
}

export function publicStage(stage: "judge" | "prepare") {
  const raw = rawAttentionConfig()[stage] ?? {};
  const apiKey = typeof raw.apiKey === "string" ? raw.apiKey : "";
  // Presence only: never echo a key fragment (even the last four characters) through the API.
  const key = apiKey.length > 0 && !apiKey.startsWith("${");
  return { provider: raw.provider ?? "", name: raw.name ?? "", baseURL: raw.baseURL ?? "", key };
}
type StageStatus = { id: string; key: boolean; provider: string };
let modelStatusCache: { id: string; key: boolean; judge: StageStatus; prepare: StageStatus } | null = null;

export function invalidateModelStatusCache(): void { modelStatusCache = null; }

function modelStatus(): { id: string; key: boolean; judge: StageStatus; prepare: StageStatus } {
  if (!modelStatusCache) {
    const stages = attentionStageStatus();
    modelStatusCache = { id: stages.judge.id, key: stages.judge.key, judge: stages.judge, prepare: stages.prepare };
  }
  return modelStatusCache;
}

function uiPrefsPath(): string { return join(stateDir(), 'ui-prefs.json'); }
function readUiPrefs(): Record<string, any> { try { return JSON.parse(readFileSync(uiPrefsPath(), 'utf8')) as Record<string, any>; } catch { return {}; } }
export function writeUiPrefs(patch: Record<string, any>): void { mkdirSync(stateDir(), { recursive: true }); writeFileSync(uiPrefsPath(), JSON.stringify({ ...readUiPrefs(), ...patch }, null, 2), 'utf8'); }
function readUiLanguage(): 'zh' | 'en' { return readUiPrefs().language === 'en' ? 'en' : 'zh'; }
export type AccentColor = 'blue' | 'teal' | 'violet';
export function readAccentColor(): AccentColor { const v = readUiPrefs().accent; return v === 'teal' || v === 'violet' ? v : 'blue'; }
export interface UrgentPrefs { enabled: boolean; granularity: 'count' | 'detail'; }
export function readUrgentPrefs(): UrgentPrefs { const raw = readUiPrefs().urgent; return { enabled: raw?.enabled !== false, granularity: raw?.granularity === 'detail' ? 'detail' : 'count' }; }
export function statusPayload(ledger: Ledger, framePath?: string, heartbeatPath?: string, sourcesPath?: string, selfUseFile?: string, dshApprovalBroker?: DshApprovalBroker, agentos: AgentOsChannelStatus = agentosChannelStatus(sourcesPath), policiesPath?: string, sourceCapabilityOptions?: SourceCapabilityDiscoveryOptions, codexIntegration?: CodexIntegrationStatus) {
  const events = ledger.all();
  const metrics = summarize(events);
  const agentosChannel = agentos;
  const requestById = new Map<string, any>();
  for (const e of events) if (e.kind === 'request_received') requestById.set(e.request.id, e.request);
  const terminal = terminalStates(events);

  let sourceStatus: Record<string, { at?: string; count?: number; warnings?: number; error?: string | null }> = {};
  try { sourceStatus = JSON.parse(readFileSync(sourcesStatusPath(), 'utf8')); } catch {}
  let sourcesError: string | null = null;
  let sources: any[] = [];
  try {
    sources = Object.entries(loadSources(sourcesPath).sources).map(([id, src]) => ({
      id,
      enabled: src.enabled,
      detected: src.paths.some(p => existsSync(p)),
      path: src.paths[0] ?? '',
      ...(src.reply ? { replyChannel: true } : {}),
      ...(sourceStatus[id] ?? {}),
    }));
  } catch (error) {
    sourcesError = error instanceof Error ? error.message : String(error);
  }
  // Read-only capability matrix (presentation only): never routes, gates or authorizes anything.
  const capabilityOptions: SourceCapabilityDiscoveryOptions = { ...(sourceCapabilityOptions ?? {}) };
  if (capabilityOptions.sourcesPath === undefined && sourcesPath !== undefined) capabilityOptions.sourcesPath = sourcesPath;
  let codexStatus: CodexIntegrationStatus;
  if (codexIntegration) {
    codexStatus = codexIntegration;
    capabilityOptions.codexAppServerAttached = codexStatus.attached === true;
    capabilityOptions.codexControlSocketPresent = codexStatus.socketPresent === true;
  } else {
    let socketPresent = false;
    if (typeof capabilityOptions.codexControlSocketPresent === 'boolean') socketPresent = capabilityOptions.codexControlSocketPresent;
    else { try { socketPresent = codexDaemonControlSocketPresent(); } catch { socketPresent = false; } }
    codexStatus = { socketPresent, attached: capabilityOptions.codexAppServerAttached === true, lastError: null, subscribedThreads: 0, experimentalApiDeclared: false };
    capabilityOptions.codexControlSocketPresent = socketPresent;
    capabilityOptions.codexAppServerAttached = codexStatus.attached;
  }
  const sourceCapabilities = sourceCapabilitiesView(capabilityOptions);

  const recent = activeLedgerEvents(events).filter(e => e.kind !== 'archive' && e.kind !== 'held_archive').slice(-6).reverse().map(e => {
    let summary = '';
    if (e.kind === 'request_received') summary = e.request.summary;
    else if (e.kind === 'allocation') summary = e.allocation.disposition + '/' + e.allocation.form;
    else if (e.kind === 'judge') summary = 'judge ' + e.judged.form;
    else if (e.kind === 'prepared') summary = e.prepared.engine ?? 'prepared';
    else if (e.kind === 'action') summary = e.action.kind + ' ' + e.action.status;
    else if (e.kind === 'resolution') summary = 'resolution ' + e.resolution.status + (e.resolution.verb ? ' ' + e.resolution.verb : '') + (e.resolution.receipt?.outcome ? ' ' + e.resolution.receipt.outcome : '');
    else if (e.kind === 'dsh_reply') summary = 'reply ' + e.reply.state + (e.reply.turn !== undefined ? ' turn ' + e.reply.turn : '');
    else if (e.kind === 'codex_reply') summary = 'codex reply ' + e.reply.state;
    else if (e.kind === 'delivery' || e.kind === 'acted' || e.kind === 'defer' || e.kind === 'resurface') summary = e.requestId;
    else if (e.kind === 'distinction') summary = 'cut ' + e.distinction.id;
    else if (e.kind === 'surfaced') summary = 'surfaced ' + e.requestId;
    else if (e.kind === 'delivery_blocked') summary = 'blocked ' + e.requestId;
    return { kind: e.kind, at: (e as any).at ?? '', summary: String(summary).slice(0, 100) };
  });

  let frame: any = null;
  try {
    frame = loadFrame(framePath ?? defaultFramePath(), { policiesPath });
  } catch {
    frame = null;
  }
  const heartbeat = readHeartbeat(heartbeatPath ?? defaultHeartbeatPath());
  const lastTick = heartbeat?.lastTickAt ? Date.parse(heartbeat.lastTickAt) : 0;
  const healthy = heartbeat?.running === true && lastTick > 0 && Date.now() - lastTick < 90_000;
  const health = { ...(heartbeat ?? {}), healthy };
  const now = new Date();
  const spend = frame ? computeSpend(events, frame, now) : undefined;
  const selfUseState = readSelfUse(selfUseFile);
  const selfuse = selfUseState ? selfUseStatus(selfUseState, events, now) : null;
  const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  const nextWindow = frame ? nextFrameWindow(frame, now) : null;

  const allocationByRequest = new Map<string, Allocation>();
  for (const e of events) {
    if (e.kind !== 'allocation') continue;
    const id = e.allocation.requestIds[0];
    const previous = allocationByRequest.get(id);
    if (!previous || (e.allocation.revision ?? 0) >= (previous.revision ?? 0)) allocationByRequest.set(id, e.allocation);
  }
  const allocations = [...allocationByRequest.values()];
  const statusDistinctionsById = new Map<string, any>();
  for (const e of events) if (e.kind === 'distinction') statusDistinctionsById.set(e.distinction.id, e.distinction);

  const surface = surfacePayload(ledger, frame ?? undefined, now);
  const surfaceWithPending = withPendingInSurface(surface, dshApprovalBroker, ledger, frame ?? undefined, now);
  withPendingUnavailable(surfaceWithPending, ledger, dshApprovalBroker, agentosChannel);
  withBridgeChoiceViews(surfaceWithPending, ledger, sourcesPath);
  // Counters are read after the live pending overlay: a promoted question/deferred item must not
  // be reported as pending 0 / deferred 1 while it is rendered in Up next.
  surfaceWithPending.counts = surfaceCounts(surfaceWithPending.groups);
  const counts = surfaceWithPending.counts;
  // Legacy /api/deferred + status.debt shape (kept for compatibility; the UI now projects surface.groups).
  const debtAfterOverlay = [
    ...(surfaceWithPending.groups.find((g: any) => g.id === 'pausedByHozo')?.items ?? []),
    ...(surfaceWithPending.groups.find((g: any) => g.id === 'deferredByUser')?.items ?? []),
  ].map((d: any) => ({
    id: d.id,
    summary: d.summary,
    reason: d.deferReason ?? d.reason,
    until: d.deferUntil,
    windowId: d.allocation?.windowId,
    ageHours: d.bucket === 'deferredByUser' && d.deferAgeHours != null ? d.deferAgeHours : d.ageHours,
    at: d.allocation?.decidedAt,
    request: d.request,
    lastResolution: d.lastResolution,
  }));
  const focusGroup = surfaceWithPending.groups.find((g: any) => g.id === 'focus');
  // Funnel counts are current user-facing counts: archived requests leave them; Observability still shows raw history.
  const funnelEvents = activeLedgerEvents(events);
  const funnelAllocations = [...latestAllocations(funnelEvents).values()];
  const funnel = {
    received: distinctRequestReceipts(funnelEvents).length,
    absorbed: funnelAllocations.filter(a => isNoAttention(a)).length,
    accepted: funnelAllocations.filter(a => isDeliverableAccept(a)).length,
    pending: counts.focus + counts.glance + counts.upcoming + counts.missed,
    due: counts.dueNow,
    urgentDue: (focusGroup?.items ?? []).filter((i: any) => i.deliveryState?.kind === 'urgent').length,
    deferred: counts.pausedByHozo + counts.deferredByUser,
    delivered: funnelEvents.filter(e => e.kind === 'delivery').length,
  };
  metrics.pending = funnel.pending;

  const reviewDue = (frame as any)?.reviewDue;
  const overdue = typeof reviewDue === 'string' && Number.isFinite(Date.parse(reviewDue)) && Date.parse(reviewDue) < now.getTime();

  const goal0 = frame && Array.isArray(frame.goal) ? frame.goal[0] : null;
  const goalText = goal0 && typeof goal0 === 'object' ? String((goal0 as Record<string, unknown>).text ?? '') : '';
  const doneWhen = goal0 && typeof goal0 === 'object' ? String((goal0 as Record<string, unknown>).doneWhen ?? '') : '';
  const goals = frameGoalViews(frame?.goal);
  let dshProfiles: string[] = [];
  try { dshProfiles = readdirSync(join(dshHome(), 'profiles'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch {}
  const dshTarget = dshPluginTarget();
  const dshInstalled = dshPluginInstalled();
  const dshRegistered = dshRegisteredProfiles();
  const dshCommand = 'dsh plugin --profile ' + (dshProfiles[0] ?? '<profile>') + ' add ' + dshTarget;
  const urgentDueItems = (focusGroup?.items ?? []).filter((i: any) => i.deliveryState?.kind === 'urgent');

  // Configuration discovery is read-only diagnostics: paths/kinds only, never key values.
  const configSources = configSourceCandidates();
  const envSources = envSourceCandidates();
  const effectiveConfig = resolvedConfigSource() ?? null;
  const held = heldState(events);
  const currentHeldFrameRef = frame ? frameReference(frame) : undefined;
  const capabilityView = frame ? frameCapabilityView(frame) : undefined;
  const heldItems = held.items.map(item => {
    const check = frame && currentHeldFrameRef && item.evaluated && !item.legacy ? heldFrameCheck(item, frame, currentHeldFrameRef) : undefined;
    return {
      id: item.id, legacy: item.legacy, evaluated: item.evaluated, reason: item.reason, summary: String(item.request?.summary ?? item.id).slice(0, 200),
      ...(item.frameRef ? { frameRef: item.frameRef } : {}),
      ...(check?.blocked ? { releaseBlocked: true, releaseBlockedReason: check.code ?? 'frame_changed' } : {}),
    };
  });
  const releaseBlocked = heldItems.filter(item => item.releaseBlocked).length;
  const releaseBlockedReasons: Record<string, number> = { frame_changed: 0, frame_ref_missing: 0, frame_ref_inconsistent: 0 };
  for (const item of heldItems) if (item.releaseBlockedReason) releaseBlockedReasons[item.releaseBlockedReason] = (releaseBlockedReasons[item.releaseBlockedReason] ?? 0) + 1;
  return {
    metrics,
    held: { count: held.items.length, newHeld: held.newHeld, legacy: held.legacy, evaluated: held.evaluated, pendingEvaluation: held.pendingEvaluation, releaseBlocked, releaseBlockedReasons, items: heldItems.slice(0, 30) },
    channels: { agentos: agentosChannel },
    configSources: { config: effectiveConfig, configCandidates: configSources, envCandidates: envSources },
    sources,
    sourcesError,
    sourceCapabilities,
    integrations: {
      dsh: { installed: dshInstalled, registered: dshRegistered.length > 0, registeredProfiles: dshRegistered, target: dshTarget, profiles: dshProfiles, command: dshCommand },
      codex: {
        socketPresent: codexStatus.socketPresent === true,
        attached: codexStatus.attached === true,
        lastError: typeof codexStatus.lastError === 'string' ? codexStatus.lastError : null,
        subscribedThreads: typeof codexStatus.subscribedThreads === 'number' ? codexStatus.subscribedThreads : 0,
        experimentalApiDeclared: codexStatus.experimentalApiDeclared === true,
      },
    },
    recent,
    lastEventAt: recent[0]?.at ?? null,
    health,
    funnel,
    counts: surfaceWithPending.counts,
    debt: debtAfterOverlay,
    frame: frame ? { domain: framePath ? frame.domain : activeDomain(), version: frame.version, status: frame.status, reviewDue, overdue, nextWindow, nextWindowStartAt: nextWindowStartAfter(frame, now), goalText, doneWhen, goals, never: frame.never, outOfScope: frame.outOfScope, windows: frame.windows, budget: frame.budget ?? {}, priorityRules: frame.priorityRules, quiet: frame.quiet, allocation: frame.allocation, autonomy: frame.autonomy, bootstrap: isBootstrapFrame(frame), preset: typeof frame.raw?.preset === 'string' ? frame.raw.preset : undefined, capabilityGrants: capabilityView?.explicitGrants ?? [], capabilityAvailability: capabilityView ?? null, generalPreset: GENERAL_FRAME_PRESET, generalDefaults: generalFrameDefaults(), provenance: frameProvenance(frame) } : null,
    spend,
    selfuse,
    model: modelStatus(),
    modelReadiness: attentionReadinessForFrame(frame),
    judgeSpans: readJudgeSpans(50),
    judgeSummary: summarizeJudgeSpans(readJudgeSpans(50)),
    cutErrors: cutIntegrityIssues(ledger.all()).length,
    version: hozoVersion(),
    language: readUiLanguage(),
    accentColor: readAccentColor(),
    urgentNotifications: readUrgentPrefs(),
    urgentSamples: urgentDueItems.slice(0, 3).map((i: any) => i.request?.summary ?? i.id),
    surface: surfaceWithPending,
  };
}
