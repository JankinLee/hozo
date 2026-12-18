import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ledger } from './ledger.js';
import { renderBridge } from './bridge.js';
import { summarize } from './core/metrics.js';
import { loadSources } from './sources.js';
import { computeSpend } from './core/budget.js';
import { loadFrame } from './frame.js';
import { allocationDeliveryState } from './core/delivery-window.js';
import { terminalStates } from './core/terminal-state.js';
import type { Allocation, Frame, LedgerEvent } from './core/types.js';
import { dshHome, dshPluginInstalled, dshPluginTarget, dshRegisteredProfiles } from './integrations/dsh.js';
import { activeDomain, framePath as defaultFramePath, heartbeatPath as defaultHeartbeatPath, sourcesStatusPath, stateDir } from './home.js';
import { isBootstrapFrame } from './bootstrap.js';
import { cutCardNote, cutIntegrityIssues, resolveDistinction } from './core/distinction.js';
import { buildSurfaceContext, classifySurfaceUnit, type SurfaceBucket } from './core/surface-state.js';
import { readSelfUse, selfUseStatus } from './selfuse.js';
import { hozoVersion } from './version.js';
import { readJudgeSpans, summarizeJudgeSpans } from './spans.js';
import { attentionStageStatus } from '../model.js';
import { attentionModelReadiness } from './model-readiness.js';
import { defaultConfigPath } from '../config/loader.js';
import type { DshApprovalBroker, PendingActionView } from './approval-bridge.js';
import { AGENTOS_DECISION_HANDOFF, AGENTOS_DECISION_UNSUPPORTED_REASON, agentosInterruptedRequests } from './agentos-decision.js';
import { authorityLabel, reasonLabel } from './reason-label.js';
import { dshReplyView, latestDshReplyByItem } from './dsh-reply.js';
import { claudeReplyView, isClaudeReplyableRequest, isRetryableClaudeReply, latestClaudeReplyByItem } from './claude-reply.js';

// Read models and preference helpers extracted from ui.ts (E5 stage 2).
// No HTTP handlers here: startUiServer stays in ui.ts and re-exports the public surface.

export const SURFACE_BUCKETS: SurfaceBucket[] = ['focus', 'glance', 'upcoming', 'missed', 'pausedByHozo', 'deferredByUser', 'digest', 'handled', 'closed', 'needsRepair'];

const SURFACE_GROUP_META: Record<SurfaceBucket, { title: string; hint: string }> = {
  focus: { title: '现在 · 重点', hint: '当前窗口内要你现在处理' },
  glance: { title: '现在 · 速览', hint: '当前窗口内的轻量速览' },
  upcoming: { title: '等窗口', hint: '已接受，到窗口时会出现' },
  missed: { title: '错过窗口', hint: '窗口已过，仍等你处理' },
  pausedByHozo: { title: 'Hozo 暂缓', hint: '已接受，但 Hozo 先没有排窗口' },
  deferredByUser: { title: '你延后的', hint: '你选择晚点再看' },
  digest: { title: '只读摘要', hint: '知道就好，不占当前窗' },
  handled: { title: 'Hozo 已办', hint: '已按授权或硬边界处理完' },
  closed: { title: '已结束', hint: '已忽略或已处理的历史' },
  needsRepair: { title: '待检查', hint: '记录不完整，Hozo 不猜归哪类' },
};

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

function handledResultLabel(a: Allocation, r: any): string {
  if (r && r.by === 'a_attn' && r.status === 'succeeded' && r.authorization?.allowed === true) return '已代行';
  if (a.autonomy?.capability === 'low_risk_decide') return '已代决';
  if (a.disposition === 'return') return '已打回';
  if (a.disposition === 'reject') return '已拒绝';
  if (a.autonomy?.capability === 'reject_pseudo') return '已打回';
  return '已吸收';
}

function upcomingWindowLabel(a: Allocation, ds: any, frame: Frame | undefined, now: Date): string | undefined {
  if (ds && ds.kind === 'scheduled' && ds.windowLabel && ds.windowLabel !== 'next window') return ds.windowLabel;
  if (a.form === 'now') {
    if (a.windowDate) {
      const w = frame?.windows?.find(x => x.id === a.windowId && x.depth !== 'glance');
      if (w) return w.id + ' ' + a.windowDate + ' ' + w.start + '–' + w.end;
      if (frame) {
        const nw = nextFrameWindow(frame, now, true);
        if (nw) return nw.label + ' · ' + nw.id;
      }
    } else if (frame) {
      // delivery-window.ts excludes glance windows for form=now; never promise a glance window here.
      const nw = nextFrameWindow(frame, now, true);
      if (nw) return nw.label + ' · ' + nw.id;
    }
  }
  return undefined;
}

function buildSurfaceItems(ledger: Ledger, frame?: Frame, now = new Date()): any[] {
  const events = ledger.all();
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
  const latest = latestAllocations(events);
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
    const request = requestById.get(id);
    const cls = classifySurfaceUnit({ id, allocation: a, request }, ctx);
    const resolved = resolveDistinction(a, id, ctx.distinctions);
    const distinction = resolved.ok ? resolved.distinction : undefined;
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
      prepared: preparedById.get(id),
      distinction,
      deliveryState: cls.deliveryState,
      wasShown: cls.wasShown,
      cutNote: distinction ? cutCardNote(distinction) : '',
      bridge: request ? renderBridge(request, a, { design: '—', reentry, escapes: escapesById.get(id) ?? [] }) : '',
      lastResolution,
      summary: request?.summary ?? id,
      reason: a.reason,
      reasonLabel: reasonLabel(a.reason),
      authorityLabel: authorityLabel(a),
      ageHours: Number.isFinite(decidedMs) ? Math.max(0, (now.getTime() - decidedMs) / 3_600_000) : undefined,
    };
    if (!item.deliveryState && (a.form === 'now' || a.form === 'batch' || a.form === 'defer')) {
      item.deliveryState = allocationDeliveryState(a, frame, now, ctx.terminalWithoutInvalidAattn.get(id) === 'open');
    }
    if (cls.repairReason) item.repairReason = cls.repairReason;
    if (cls.bucket === 'handled') {
      item.outcome = a.disposition;
      item.resultLabel = handledResultLabel(a, lastResolution);
    }
    if (cls.bucket === 'closed') {
      const t = ctx.terminalWithoutInvalidAattn.get(id);
      item.closedKind = t === 'ignored' ? 'ignored'
        : t === 'resolved' ? (lastResolution?.by === 'user' ? 'resolved' : 'resolved-unverified')
        : actedIds.has(id) ? 'acted'
        : t === 'delivered' ? 'legacy-delivered' : 'legacy-absorbed';
    }
    if (cls.bucket === 'deferredByUser') {
      const deferEv = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'defer' }> => e.kind === 'defer' && e.requestId === id);
      item.deferReason = deferEv?.reason;
      item.deferUntil = deferEv?.until;
      item.deferAt = deferEv?.at;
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
    if (latest.has(id) || aliases.has(id)) continue;
    items.push({ id, bucket: 'needsRepair', repairReason: 'missing-allocation', request, summary: request?.summary ?? id, wasShown: ctx.delivered.has(id) || ctx.surfaced.has(id) });
  }
  // R14: attach the latest durable Hozo→DSH reply state to its card. Only items with a real
  // dsh_reply ledger record get `dshReply`; no capability is invented for other sources.
  const dshReplies = latestDshReplyByItem(events);
  if (dshReplies.size > 0) {
    for (const item of items) {
      const reply = dshReplies.get(item.id);
      if (reply) item.dshReply = dshReplyView(reply, now.getTime());
    }
  }
  // R16: same card attachment for durable Hozo→Claude CLI replies. Only real ledger records get `claudeReply`.
  const claudeReplies = latestClaudeReplyByItem(events);
  if (claudeReplies.size > 0) {
    for (const item of items) {
      const reply = claudeReplies.get(item.id);
      if (reply) {
        const view = claudeReplyView(reply, now.getTime());
        item.claudeReply = { ...view, retryable: isRetryableClaudeReply(view) };
      }
    }
  }
  // R16: replying any old Claude Stop resumes the session's CURRENT state. Flag every replyable
  // Claude turn that is not the latest Stop for its session so the UI can show an explicit warning.
  const latestClaudeTurnBySession = new Map<string, string>();
  for (const e of events) {
    if (e.kind !== 'request_received' || !isClaudeReplyableRequest(e.request)) continue;
    const sid = typeof e.request.sourceRef?.sessionId === 'string' ? e.request.sourceRef.sessionId : '';
    const canonical = aliasToAnchor.get(e.request.id) ?? e.request.id;
    if (sid) latestClaudeTurnBySession.set(sid, canonical);
  }
  if (latestClaudeTurnBySession.size > 0) {
    for (const item of items) {
      if (!item.request || !isClaudeReplyableRequest(item.request)) continue;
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
  counts.noAction = counts.digest + counts.handled;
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
    .sort((a, b) => (b.ageHours ?? 0) - (a.ageHours ?? 0));
}

export function surfacePayload(ledger: Ledger, frame: any, now = new Date()) {
  const items = buildSurfaceItems(ledger, frame ?? undefined, now);
  const sortFor = (id: SurfaceBucket, arr: any[]) => {
    if (id === 'handled' || id === 'closed') return arr.slice().sort((a, b) => String(b.allocation?.decidedAt ?? '').localeCompare(String(a.allocation?.decidedAt ?? '')));
    if (id === 'pausedByHozo' || id === 'deferredByUser') return arr.slice().sort((a, b) => (b.ageHours ?? 0) - (a.ageHours ?? 0));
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
  let request: any;
  let latest: Allocation | undefined;
  let prepared: any;
  let lastResolution: any;
  let escapes: any[] = [];
  const marks: string[] = [];
  const distinctions = new Map<string, any>();
  for (const e of events) {
    if (e.kind === 'request_received' && e.request.id === id) request = e.request;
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
  return {
    id, bucket: 'focus', allocation: latest, request, prepared, distinction: resolved.distinction,
    deliveryState: allocationDeliveryState(latest, frame ?? undefined, now, terminal.get(id) === 'open'),
    wasShown: events.some(e => (e.kind === 'delivery' || e.kind === 'surfaced') && e.requestId === id),
    cutNote: resolved.distinction ? cutCardNote(resolved.distinction) : '',
    bridge: request ? renderBridge(request, latest, { design: '—', reentry: marks.length ? marks.slice(-2).join(' · ') : undefined, escapes }) : '',
    lastResolution, outcome: latest.disposition, reason: latest.reason,
    reasonLabel: reasonLabel(latest.reason), authorityLabel: authorityLabel(latest),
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
  const brokerIds = new Set(broker?.pendingIds() ?? []);
  for (const request of agentosInterruptedRequests(ledger.all())) {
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

/** Pending source decisions must stay visible: pull them into focus, including orphans no normal bucket shows. */
export function withPendingInSurface(surface: any, broker: DshApprovalBroker | undefined, ledger: Ledger, frame: Frame | null | undefined, now = new Date()): any {
  const views = pendingViewMap(broker);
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

function nextFrameWindow(frame: any, now: Date, excludeGlance = false): any {
  const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const shortDays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  for (let offset = 0; offset < 7; offset++) {
    const d = new Date(now);
    d.setDate(d.getDate() + offset);
    const day = dayNames[d.getDay()];
    const hhmm = offset === 0
      ? String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0')
      : '00:00';
    const candidates = frame.windows.filter((w: any) =>
      (!excludeGlance || w.depth !== 'glance') &&
      (!w.days || w.days.includes(day) || w.days.includes('all')) && w.end > hhmm)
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
  const key = apiKey.startsWith('dpapi:') ? "••••" : apiKey && !apiKey.startsWith("${") ? "••••" + apiKey.slice(-4) : apiKey;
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
export function statusPayload(ledger: Ledger, framePath?: string, heartbeatPath?: string, sourcesPath?: string, selfUseFile?: string, dshApprovalBroker?: DshApprovalBroker, agentos: AgentOsChannelStatus = agentosChannelStatus(sourcesPath)) {
  const events = ledger.all();
  const metrics = summarize(events);
  const agentosChannel = agentos;
  const requestById = new Map<string, any>();
  for (const e of events) if (e.kind === 'request_received') requestById.set(e.request.id, e.request);
  const terminal = terminalStates(events);

  let sourceStatus: Record<string, { at?: string; count?: number; warnings?: number; error?: string | null }> = {};
  try { sourceStatus = JSON.parse(readFileSync(sourcesStatusPath(), 'utf8')); } catch {}
  const sources = Object.entries(loadSources(sourcesPath).sources).map(([id, src]) => ({
    id,
    enabled: src.enabled,
    detected: src.paths.some(p => existsSync(p)),
    path: src.paths[0] ?? '',
    ...(sourceStatus[id] ?? {}),
  }));

  const recent = events.slice(-6).reverse().map(e => {
    let summary = '';
    if (e.kind === 'request_received') summary = e.request.summary;
    else if (e.kind === 'allocation') summary = e.allocation.disposition + '/' + e.allocation.form;
    else if (e.kind === 'judge') summary = 'judge ' + e.judged.form;
    else if (e.kind === 'prepared') summary = e.prepared.engine ?? 'prepared';
    else if (e.kind === 'action') summary = e.action.kind + ' ' + e.action.status;
    else if (e.kind === 'resolution') summary = 'resolution ' + e.resolution.status + (e.resolution.verb ? ' ' + e.resolution.verb : '') + (e.resolution.receipt?.outcome ? ' ' + e.resolution.receipt.outcome : '');
    else if (e.kind === 'dsh_reply') summary = 'reply ' + e.reply.state + (e.reply.turn !== undefined ? ' turn ' + e.reply.turn : '');
    else if (e.kind === 'delivery' || e.kind === 'acted' || e.kind === 'defer' || e.kind === 'resurface') summary = e.requestId;
    else if (e.kind === 'distinction') summary = 'cut ' + e.distinction.id;
    else if (e.kind === 'surfaced') summary = 'surfaced ' + e.requestId;
    else if (e.kind === 'delivery_blocked') summary = 'blocked ' + e.requestId;
    return { kind: e.kind, at: (e as any).at ?? '', summary: String(summary).slice(0, 100) };
  });

  let frame: any = null;
  try {
    frame = loadFrame(framePath ?? defaultFramePath());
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
    ageHours: d.ageHours,
    at: d.allocation?.decidedAt,
    request: d.request,
    lastResolution: d.lastResolution,
  }));
  const focusGroup = surfaceWithPending.groups.find((g: any) => g.id === 'focus');
  const funnel = {
    received: events.filter(e => e.kind === 'request_received').length,
    absorbed: allocations.filter(a => a.disposition === 'absorb').length,
    accepted: allocations.filter(a => a.disposition === 'accept').length,
    pending: counts.focus + counts.glance + counts.upcoming + counts.missed,
    due: counts.dueNow,
    urgentDue: (focusGroup?.items ?? []).filter((i: any) => i.deliveryState?.kind === 'urgent').length,
    deferred: counts.pausedByHozo + counts.deferredByUser,
    delivered: events.filter(e => e.kind === 'delivery').length,
  };
  metrics.pending = funnel.pending;

  const reviewDue = (frame as any)?.reviewDue;
  const overdue = typeof reviewDue === 'string' && Number.isFinite(Date.parse(reviewDue)) && Date.parse(reviewDue) < now.getTime();

  const goal0 = frame && Array.isArray(frame.goal) ? frame.goal[0] : null;
  const goalText = goal0 && typeof goal0 === 'object' ? String((goal0 as Record<string, unknown>).text ?? '') : '';
  const doneWhen = goal0 && typeof goal0 === 'object' ? String((goal0 as Record<string, unknown>).doneWhen ?? '') : '';
  let dshProfiles: string[] = [];
  try { dshProfiles = readdirSync(join(dshHome(), 'profiles'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch {}
  const dshTarget = dshPluginTarget();
  const dshInstalled = dshPluginInstalled();
  const dshRegistered = dshRegisteredProfiles();
  const dshCommand = 'dsh plugin --profile ' + (dshProfiles[0] ?? '<profile>') + ' add ' + dshTarget;
  const urgentDueItems = (focusGroup?.items ?? []).filter((i: any) => i.deliveryState?.kind === 'urgent');

  return {
    metrics,
    channels: { agentos: agentosChannel },
    sources,
    integrations: { dsh: { installed: dshInstalled, registered: dshRegistered.length > 0, registeredProfiles: dshRegistered, target: dshTarget, profiles: dshProfiles, command: dshCommand } },
    recent,
    lastEventAt: recent[0]?.at ?? null,
    health,
    funnel,
    counts: surfaceWithPending.counts,
    debt: debtAfterOverlay,
    frame: frame ? { domain: framePath ? frame.domain : activeDomain(), version: frame.version, status: frame.status, reviewDue, overdue, nextWindow, goalText, doneWhen, never: frame.never, outOfScope: frame.outOfScope, windows: frame.windows, budget: frame.budget ?? {}, priorityRules: frame.priorityRules, quiet: frame.quiet, allocation: frame.allocation, autonomy: frame.autonomy, bootstrap: isBootstrapFrame(frame) } : null,
    spend,
    selfuse,
    model: modelStatus(),
    modelReadiness: attentionModelReadiness(),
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
