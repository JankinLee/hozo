import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Ledger } from '../infrastructure/ledger.js';
import { executeDraft, DEFAULT_ACT_POLICY } from '../application/act.js';
import { addSource, disableSource, enableSource, isSourceEnabled, loadSources, removeSource } from '../infrastructure/sources.js';
import { canDeliver, isDeliveryForm } from '../core/budget.js';
import { applyRuntimePolicyView, frameReference, loadFrame, parseFrameContent, updateFrameContent } from '../application/frame.js';
import { draftFrame, parseFrameContract, FrameDraftError } from '../application/frame-draft.js';
import { defaultActForm, isGlanceState, windowArrivalForm } from '../core/delivery-window.js';
import { isDeliverableAccept, isNoAttention } from '../core/allocation-semantics.js';
import { DEFAULT_AUTONOMY_LEVEL, autonomyTransitionProblem, deriveAutonomyEvidence, describeAutonomy, effectiveAutonomyLevel, normalizeAutonomy } from '../core/autonomy.js';
import { dshHome, dshPluginTarget, dshRegisteredProfiles, installDshPlugin, uninstallDshPlugin } from '../adapters/integrations/dsh.js';
import { GENERAL_FRAME_PRESET, ensureFrame, frameTemplate, isBootstrapFrame } from '../application/bootstrap.js';
import { activeDomain, activeDomainPath, attentionDir, domainFramePath, framePath as defaultFramePath, heartbeatPath as defaultHeartbeatPath, policiesPath, selfUsePath, stateDir } from '../infrastructure/home.js';
import { ensurePolicyLibrary, loadPolicies, policyHealth, policyHitStats } from '../application/policy.js';
import { policyOutcomeStats } from '../application/policy-outcomes.js';
import { inferActionRegrets, learningAppliedEvent, learningApplyError, learningRevocationEvent, learningSupersedeEvents, learningUseSummary, startLearningOptimization, summarizeLearning, verifyLearningOptimization } from '../application/learning.js';
import { confirmedPolicyIds, IMPLEMENTED_POLICY_IDS } from '../core/policy-gate.js';
import { findBoundedActGrant } from '../core/bounded-act.js';
import { isQuickGrantCapability } from '../core/source-action-contract.js';
import { acquireAutonomyFrameLock, autonomyTransactionPath, recoverAutonomyTransaction, sha256Text, writeTextAtomic } from '../application/autonomy-recovery.js';
import { repairLegacyOutcomeAllocations } from '../application/outcome-repair.js';
import { buildReport, renderReport } from '../core/report.js';
import { prepareRequest } from '../application/prepare.js';
import { attachDistinction } from '../core/distinction.js';
import { terminalStates } from '../core/terminal-state.js';
import { heldState } from '../application/held.js';
import { startSelfUse } from '../application/selfuse.js';
import { hozoVersion } from '../infrastructure/version.js';
import { renderTrace, traceRequest } from '../core/trace.js';
import { html } from './ui-client.js';
import { attentionStageStatus, createAttentionModel } from '../../model.js';
import { ATTN_UNAVAILABLE_REASON, BOOTSTRAP_FRAME_REASON, attentionModelReadiness, attentionReadinessForFrame, attentionReadyForFrame, invalidateModelReadinessCache } from '../application/model-readiness.js';
import { generateText } from 'ai';
import { defaultConfigPath } from '../../config/loader.js';
import { isProtectedSecret, protectSecretForConfig } from '../../security/secret.js';
import type { Allocation, AutonomyActionGrant, AutonomyGrant, Form, Frame, LedgerEvent } from '../core/types.js';
import type { DshApprovalBroker } from '../adapters/approval-bridge.js';
import { AGENTOS_DECISION_CAPABILITY, AGENTOS_DECISION_HANDOFF, AGENTOS_DECISION_UNSUPPORTED_REASON, agentosSourceRef } from '../adapters/agentos-decision.js';
import { summarize } from '../core/metrics.js';
import { deriveMemories, type AutonomyMemoryItem } from '../application/autonomy-memory.js';
import { calibrationMode } from '../application/autonomy-decision.js';
import { listLearningProposals } from '../application/memory-review.js';
import { releaseHeldRequests } from '../application/held-runtime.js';
import { confirmArchive, confirmHeldArchive, planHeldArchive, previewArchive } from '../application/archive.js';
import { isArchivedUnit } from '../core/archive.js';
import { loadObservabilityPayload, parseObsRange, readObservabilityTrace } from '../application/observability.js';
import { requestDshReply } from '../adapters/replies/dsh-reply.js';
import { requestClaudeReply } from '../adapters/replies/claude-reply.js';
import type { ClaudeReplyRunner } from '../adapters/replies/claude-reply-runner.js';
import { codexReplyErrorStatus, isRetryableCodexReply, latestCodexRepliesById, requestCodexReply } from '../adapters/replies/codex-reply.js';
import type { CodexReplyRunner } from '../adapters/replies/codex-reply-runner.js';
import type { SourceCapabilityDiscoveryOptions } from '../application/source-capabilities.js';
import type { CodexIntegrationStatus } from '../adapters/integrations/codex-app-server-attach.js';
import { agentosChannelStatus, autoHandledItems, debtItems, inboxItems, invalidateModelStatusCache, listedItems, pendingUnavailableViewMap, pendingViewMap, publicStage, readAccentColor, readHeartbeat, readUrgentPrefs, statusPayload, surfacePayload, withPendingInSurface, withPendingUnavailable, writeUiPrefs } from './ui-read-model.js';
import { attachBridgeChoiceToDueItems, withBridgeChoiceViews } from './ui-read-model.js';
import { isBridgeChoiceSource, resolveBridgeChoice } from '../application/bridge-choice.js';

export { autoHandledItems, debtItems, inboxItems, listedItems, readUrgentPrefs, statusPayload, surfacePayload };
export type { AccentColor, UrgentPrefs } from './ui-read-model.js';

function autonomyCalibrationView(memories: AutonomyMemoryItem[]): { mode: 'observe' | 'hold' | 'off'; holds: Array<{ capability: string; memoryId: string; source: string; class?: string; kind?: string; expiresAt: string; reason: string }>; brief: string[] } {
  const mode = calibrationMode();
  const holds: Array<{ capability: string; memoryId: string; source: string; class?: string; kind?: string; expiresAt: string; reason: string }> = [];
  for (const m of memories) {
    if (m.status !== 'active' || m.claim.topic !== 'autonomy') continue;
    holds.push({
      capability: m.claim.capability, memoryId: m.id, source: m.scope.source,
      ...(m.scope.class !== undefined ? { class: m.scope.class } : {}),
      ...(m.scope.kind !== undefined ? { kind: m.scope.kind } : {}),
      expiresAt: m.expiresAt,
      reason: mode === 'hold' ? 'recent user action contradicted autonomous handling' : 'calibration candidate (not applied in mode=' + mode + ')',
    });
  }
  return {
    mode,
    holds,
    brief: holds.map(h => h.capability + ' 对 ' + h.source + (h.class ? ' / ' + h.class : '') + (h.kind ? ' / ' + h.kind : '') + (mode === 'hold' ? ' 当前被暂缓（' : ' 是校准候选（' + mode + '，未生效；') + h.memoryId + '，至 ' + h.expiresAt + '）'),
  };
}

function commitFrameWithAudit(ledger: Ledger, target: string, before: string, after: string, events: LedgerEvent[]): void {
  const release = acquireAutonomyFrameLock(target);
  try { commitFrameWithAuditLocked(ledger, target, before, after, events); } finally { release(); }
}

function commitFrameWithAuditLocked(ledger: Ledger, target: string, before: string, after: string, events: LedgerEvent[]): void {
  // The caller computes before/after outside the lock. Re-check inside the lock (CAS) before any write.
  const currentBefore = readFileSync(target, 'utf8');
  if (currentBefore !== before) throw new Error('frame changed concurrently; reload and retry');
  const ledgerBefore = existsSync(ledger.filePath) ? readFileSync(ledger.filePath, 'utf8') : '';
  const txId = 'autonomy_tx_' + randomBytes(8).toString('hex');
  const tagged = events.map(e => ({ ...e, txId })) as LedgerEvent[];
  const journal = autonomyTransactionPath(target);
  try {
    writeFileSync(journal, JSON.stringify({ txId, framePath: target, ledgerPath: ledger.filePath, beforeHash: sha256Text(before), afterText: after, events: tagged }), 'utf8');
    for (const e of tagged) ledger.append(e);
    writeTextAtomic(target, after);
    unlinkSync(journal);
  } catch (error) {
    // Atomic, best-effort rollback. If rollback cannot be proven complete, keep the journal for startup recovery.
    let rollbackOk = true;
    try { writeTextAtomic(ledger.filePath, ledgerBefore); } catch { rollbackOk = false; }
    try { writeTextAtomic(target, before); } catch { rollbackOk = false; }
    if (rollbackOk) { try { unlinkSync(journal); } catch {} }
    throw error;
  }
}

interface AutonomyChange { action: 'grant' | 'revoke' | 'change'; added: AutonomyActionGrant[]; removed: AutonomyActionGrant[] }
function autonomyChange(prev: AutonomyGrant | undefined, next: AutonomyGrant | undefined): AutonomyChange {
  // An unconfigured frame now resolves to the default highest level, not 0.
  const prevLevel = prev?.level ?? DEFAULT_AUTONOMY_LEVEL;
  const nextLevel = next?.level ?? DEFAULT_AUTONOMY_LEVEL;
  const key = (g: AutonomyActionGrant) => JSON.stringify([g.capability, g.verb, g.toolNames ?? null, g.policyId ?? null, g.expiresAt ?? null, g.grantedAt ?? null]);
  const tally = (list: AutonomyActionGrant[]) => {
    const map = new Map<string, { count: number; grant: AutonomyActionGrant }>();
    for (const g of list) {
      const k = key(g);
      const cur = map.get(k);
      if (cur) cur.count += 1;
      else map.set(k, { count: 1, grant: g });
    }
    return map;
  };
  const prevTally = tally(prev?.actionGrants ?? []);
  const nextTally = tally(next?.actionGrants ?? []);
  const added: AutonomyActionGrant[] = [];
  for (const [k, entry] of nextTally) {
    const before = prevTally.get(k)?.count ?? 0;
    for (let i = before; i < entry.count; i++) added.push(entry.grant);
  }
  const removed: AutonomyActionGrant[] = [];
  for (const [k, entry] of prevTally) {
    const after = nextTally.get(k)?.count ?? 0;
    for (let i = after; i < entry.count; i++) removed.push(entry.grant);
  }
  if (nextLevel > prevLevel) return { action: 'grant', added, removed };
  if (nextLevel < prevLevel) return { action: 'revoke', added, removed };
  if (added.length > 0 && removed.length > 0) return { action: 'change', added, removed };
  if (removed.length > 0) return { action: 'revoke', added, removed };
  return { action: 'grant', added, removed };
}

/** Evidence is never user input: always replace it with a fresh ledger derivation. */
function withDerivedAutonomyEvidence(next: AutonomyGrant, events: LedgerEvent[], now: Date = new Date()): AutonomyGrant {
  if (next.level === 0) {
    const { evidence: _omitted, ...rest } = next;
    return rest;
  }
  const derived = deriveAutonomyEvidence(events, now);
  return { ...next, evidence: { ...derived, ...(next.evidence?.note ? { note: next.evidence.note } : {}) } };
}

function autonomyProblemBody(problem: any, currentLevel: number) {
  return {
    error: problem.message,
    code: 'autonomy-' + problem.code,
    currentLevel,
    ...(problem.targetLevel !== undefined ? { targetLevel: problem.targetLevel } : {}),
    ...(problem.required ? { required: problem.required } : {}),
    ...(problem.actual ? { actual: problem.actual } : {}),
  };
}

export interface UiServerOptions {
  port?: number;
  ledgerPath: string;
  workspace?: string;
  framePath?: string;
  heartbeatPath?: string;
  sourcesPath?: string;
  policiesPath?: string;
  selfUsePath?: string;
  token?: string;
  /** E1: DSH approval pending decisions (shared with daemon's hook server). */
  dshApprovalBroker?: DshApprovalBroker;
  /** R16: daemon-owned Claude CLI reply runner (spawns the one-shot resume). */
  claudeReplyRunner?: ClaudeReplyRunner;
  /** Read-only capability matrix setup probes (explicit paths in tests; defaults use env/home). */
  sourceCapabilityOptions?: SourceCapabilityDiscoveryOptions;
  /** Read-only live Codex shared app-server attachment status (injected by the daemon). */
  codexIntegrationStatus?: () => CodexIntegrationStatus;
  /** G1: daemon-owned Codex reply runner (preflight + one turn/start on the attached shared app-server). */
  codexReplyRunner?: CodexReplyRunner;
  /** Optional stage models (same injection points as the daemon); undefined resolves from config. */
  judgeModel?: any;
  prepareModel?: any;
}

export interface UiServerHandle {
  port: number;
  url: string;
  close: () => Promise<void>;
}

const MAX_BODY = 100_000;

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function tailText(path: string, lines = 40): string {
  try {
    return readFileSync(path, 'utf8').split('\n').slice(-lines).join('\n');
  } catch {
    return '(missing)';
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function rejectIfArchived(events: LedgerEvent[], res: ServerResponse, requestId: string): boolean {
  if (isArchivedUnit(events, requestId)) {
    json(res, 409, { ok: false, error: 'archived', code: 'archived' });
    return true;
  }
  return false;
}

function materializeWindowArrivals(ledger: Ledger, frame: Frame | null, now: Date): { delivered: number; surfaced: number } {
  const events = ledger.all();
  const items = inboxItems(ledger, frame ?? undefined, now).filter(i => i.deliveryState.due);
  const surfaced = new Set(events.filter((e): e is Extract<LedgerEvent, { kind: 'surfaced' }> => e.kind === 'surfaced').map(e => e.requestId));
  const delivered = new Set(events.filter((e): e is Extract<LedgerEvent, { kind: 'delivery' }> => e.kind === 'delivery').map(e => e.requestId));
  const at = now.toISOString();
  let deliveredNow = 0;
  let surfacedNow = 0;
  for (const item of items) {
    if (!delivered.has(item.id)) {
      const arrivalForm = windowArrivalForm(item.allocation, item.deliveryState);
      const check = frame ? canDeliver(ledger.all(), frame, arrivalForm, now, item.allocation.bucket) : { ok: true };
      if (check.ok) {
        ledger.append({ kind: 'delivery', at, requestId: item.id, form: arrivalForm, windowArrival: true, pack: item.prepared?.pack });
        deliveredNow++;
      }
    }
    if (surfaced.has(item.id)) continue;
    ledger.append({ kind: 'surfaced', at, requestId: item.id, windowId: item.allocation.windowId });
    surfacedNow++;
  }
  return { delivered: deliveredNow, surfaced: surfacedNow };
}

export async function startUiServer(opts: UiServerOptions): Promise<UiServerHandle> {
  ensureFrame(opts.framePath ?? defaultFramePath());
  const loadUiFrame = (path = opts.framePath ?? defaultFramePath()): Frame => loadFrame(path, { policiesPath: opts.policiesPath });
  // Existing profiles may predate the built-in policy library (or pass a custom policiesPath).
  ensurePolicyLibrary(opts.policiesPath ?? process.env.HOZO_POLICIES ?? policiesPath());
  try { recoverAutonomyTransaction(opts.framePath ?? defaultFramePath(), opts.ledgerPath); } catch {}
  // Idempotent repair only with both Judge+Prepare models ready; no A_attn act when unavailable.
  if (attentionModelReadiness().ready) {
    try {
      const startupFrame = loadUiFrame();
      if (attentionReadyForFrame(startupFrame)) repairLegacyOutcomeAllocations(new Ledger(opts.ledgerPath), startupFrame, { apply: true });
    } catch {}
  }
  const uiToken = opts.token ?? randomBytes(24).toString('hex');
  const authorized = (req: IncomingMessage): boolean => {
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)) return false;
    return req.headers['x-hozo-token'] === uiToken;
  };
  const requireAuth = (req: IncomingMessage, res: ServerResponse): boolean => {
    if (authorized(req)) return true;
    json(res, 401, { error: 'unauthorized' });
    return false;
  };
  const agentosChannel = () => agentosChannelStatus(opts.sourcesPath);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const ledger = new Ledger(opts.ledgerPath);

      if (req.method === 'GET' && url.pathname === '/') {
        const text = html(uiToken);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(text) });
        res.end(text);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/model') {
        if (!requireAuth(req, res)) return;
        json(res, 200, { judge: publicStage('judge'), prepare: publicStage('prepare'), readiness: attentionModelReadiness() });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/model/migrate') {
        if (!requireAuth(req, res)) return;
        const file = defaultConfigPath();
        if (!existsSync(file)) { json(res, 200, { ok: true, migrated: 0 }); return; }
        const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
        let migrated = 0;
        const migrate = (holder: any) => {
          if (!holder || typeof holder !== "object") return;
          const key = holder.apiKey;
          if (typeof key !== "string" || !key || isProtectedSecret(key) || key.startsWith("${")) return;
          holder.apiKey = protectSecretForConfig(key);
          migrated++;
        };
        migrate(raw.model);
        migrate(raw.attention && raw.attention.judge);
        migrate(raw.attention && raw.attention.prepare);
        if (migrated > 0) { writeFileSync(file, JSON.stringify(raw, null, 2) + "\n", "utf8"); invalidateModelStatusCache(); invalidateModelReadinessCache(); }
        json(res, 200, { ok: true, migrated });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/model/test') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { stage?: string };
        const stage = body.stage === 'prepare' ? 'prepare' : body.stage === 'judge' ? 'judge' : undefined;
        if (!stage) throw new Error('stage must be judge or prepare');
        const model = createAttentionModel(stage);
        if (!model) {
          json(res, 400, { ok: false, error: 'no model/key configured for ' + stage, usable: false, readiness: attentionModelReadiness() });
          return;
        }
        const started = Date.now();
        try {
          const result = await generateText({ model, prompt: '只回复 OK' });
          const readiness = attentionModelReadiness();
          json(res, 200, { ok: true, stage, model: attentionStageStatus()[stage], latencyMs: Date.now() - started, sample: result.text.slice(0, 80), usable: readiness[stage].ready === true, readiness });
        } catch (error) {
          json(res, 400, { ok: false, error: String((error as Error).message ?? error).slice(0, 500), latencyMs: Date.now() - started, usable: false, readiness: attentionModelReadiness() });
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/model') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { stage?: string; provider?: string; name?: string; model?: string; baseURL?: string; apiKey?: string };
        const stage = body.stage === 'prepare' ? 'prepare' : body.stage === 'judge' ? 'judge' : undefined;
        if (!stage) throw new Error('stage must be judge or prepare');
        const provider = body.provider?.trim() || 'deepseek';
        if (!['deepseek', 'openai', 'custom', 'mock'].includes(provider)) throw new Error('unsupported provider');
        const name = provider === 'mock' ? 'mock-model' : (body.name ?? body.model ?? '').trim();
        if (provider !== 'mock' && !name) throw new Error('model name required');
        const file = defaultConfigPath();
        let raw: Record<string, any> = {};
        if (existsSync(file)) raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>;
        raw.attention = raw.attention && typeof raw.attention === 'object' ? raw.attention : {};
        const previous = raw.attention[stage] ?? {};
        const providerChanged = previous.provider !== undefined && previous.provider !== provider;
        const next: Record<string, any> = {
          ...previous,
          provider,
          name,
          baseURL: (body.baseURL ?? '').trim() || undefined,
        };
        if (body.apiKey) next.apiKey = protectSecretForConfig(body.apiKey);
        else if (providerChanged) delete next.apiKey;
        raw.attention[stage] = next;
        writeFileSync(file, JSON.stringify(raw, null, 2) + '\n', 'utf8');
        invalidateModelStatusCache();
        invalidateModelReadinessCache();
        json(res, 200, { ok: true, stage, provider, name, readiness: attentionModelReadiness() });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/status') {
        const status = statusPayload(ledger, opts.framePath, opts.heartbeatPath, opts.sourcesPath, opts.selfUsePath, opts.dshApprovalBroker, agentosChannel(), opts.policiesPath, opts.sourceCapabilityOptions, opts.codexIntegrationStatus?.());
        json(res, 200, {
          ...status,
          claudeReplyRunnerAvailable: !!opts.claudeReplyRunner,
          claudeReplyAvailable: !!opts.claudeReplyRunner && isSourceEnabled('claude', opts.sourcesPath),
          dshReplyAvailable: isSourceEnabled('dsh', opts.sourcesPath),
          // Codex reply is available only while the source is enabled AND Hozo is actually attached to
          // the already-running shared app-server. Socket presence alone never counts.
          codexReplyAvailable: isSourceEnabled('codex', opts.sourcesPath) && opts.codexIntegrationStatus?.()?.attached === true,
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/observability') {
        if (!requireAuth(req, res)) return;
        json(res, 200, loadObservabilityPayload(ledger, parseObsRange(url.searchParams.get('range'))));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/observability/trace') {
        if (!requireAuth(req, res)) return;
        const traceId = url.searchParams.get('traceId') ?? '';
        const result = readObservabilityTrace(traceId, { raw: url.searchParams.get('raw') === '1' });
        if (!result.ok) { json(res, result.status, { error: result.error }); return; }
        json(res, 200, result.data);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/language') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { language?: string };
        if (body.language !== 'zh' && body.language !== 'en') throw new Error('language must be zh or en');
        writeUiPrefs({ language: body.language });
        json(res, 200, { ok: true, language: body.language });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/accent') {
        json(res, 200, { accent: readAccentColor() });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/accent') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { accent?: string };
        if (body.accent !== 'blue' && body.accent !== 'teal' && body.accent !== 'violet') throw new Error('accent must be blue, teal or violet');
        writeUiPrefs({ accent: body.accent });
        json(res, 200, { accent: body.accent });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/urgent-prefs') {
        json(res, 200, readUrgentPrefs());
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/urgent-prefs') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { enabled?: boolean; granularity?: string };
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean');
        if (body.granularity !== undefined && body.granularity !== 'count' && body.granularity !== 'detail') throw new Error('granularity must be count or detail');
        const current = readUrgentPrefs();
        const next = { enabled: body.enabled ?? current.enabled, granularity: body.granularity ?? current.granularity };
        writeUiPrefs({ urgent: next });
        json(res, 200, next);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/domains') {
        const dir = join(attentionDir(), 'frames');
        const domains = existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.md')).map(n => n.slice(0, -3)).sort() : [];
        json(res, 200, { active: activeDomain(), domains });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/domain') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { domain?: string };
        const domain = body.domain?.trim();
        if (!domain || !/^[a-z0-9_-]+$/.test(domain)) throw new Error('invalid domain');
        if (!existsSync(domainFramePath(domain))) throw new Error('frame not found: ' + domain);
        mkdirSync(dirname(activeDomainPath()), { recursive: true });
        writeFileSync(activeDomainPath(), JSON.stringify({ domain, at: new Date().toISOString() }, null, 2), 'utf8');
        const nextFrame = loadUiFrame(domainFramePath(domain));
        ledger.append({ kind: 'frame_changed', at: new Date().toISOString(), version: nextFrame.version, reason: 'domain switch to ' + domain });
        json(res, 200, { ok: true, domain });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/report') {
        if (!requireAuth(req, res)) return;
        const days = Number(url.searchParams.get('days') ?? 7);
        const frame = loadUiFrame();
        const reportEvents = ledger.all();
        const text = renderReport(buildReport(reportEvents, frame, Number.isFinite(days) ? days : 7, new Date(), heldState(reportEvents).ids));
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(text);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/diagnostics') {
        if (!requireAuth(req, res)) return;
        const events = ledger.all();
        const frame = loadUiFrame();
        const sources = loadSources(opts.sourcesPath);
        const health = readHeartbeat(opts.heartbeatPath ?? defaultHeartbeatPath());
        const text = [
          'hozo diagnostics',
          'version: ' + hozoVersion(),
          'platform: ' + process.platform + ' ' + process.arch,
          'node: ' + process.version,
          'attention_dir: ' + attentionDir(),
          'frame: ' + frame.domain + ' v' + frame.version + ' status=' + frame.status,
          'ledger: ' + ledger.filePath + ' events=' + events.length,
          'metrics: ' + JSON.stringify(summarize(events)),
          'sources: ' + Object.entries(sources.sources).map(([id, s]) => id + ':' + (s.enabled ? 'on' : 'off') + ':' + (s.paths[0] ?? '')).join(' | '),
          'health: ' + JSON.stringify(health),
          '',
          '--- app-main.log ---',
          tailText(join(stateDir(), 'app-main.log')),
          '',
          '--- app-daemon.log ---',
          tailText(join(stateDir(), 'app-daemon.log')),
          '',
        ].join('\n');
        const home = process.env.USERPROFILE ?? process.env.HOME;
        const body = home ? text.replaceAll(home, '~') : text;
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/deferred') {
        json(res, 200, { items: statusPayload(ledger, opts.framePath, opts.heartbeatPath, opts.sourcesPath, opts.selfUsePath, opts.dshApprovalBroker, agentosChannel(), opts.policiesPath).debt });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/disclose') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { id?: string; level?: string };
        if (!body.id) throw new Error('id required');
        const events = ledger.all();
        if (rejectIfArchived(events, res, body.id)) return;
        if (!attentionModelReadiness().ready) { json(res, 400, { ok: false, error: ATTN_UNAVAILABLE_REASON }); return; }
        const frame = loadUiFrame();
        if (!attentionReadyForFrame(frame)) { json(res, 400, { ok: false, error: BOOTSTRAP_FRAME_REASON }); return; }
        const level = body.level === 'detail' ? 'detail' : 'summary';
        const rec = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === body.id);
        const alloc = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(body.id!));
        if (!rec || !alloc) throw new Error('request not found: ' + body.id);
        const priorPrepared = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === body.id);
        if (priorPrepared?.prepared.transform?.disclosure?.level === level) { json(res, 200, { ok: true, level, content: priorPrepared.prepared.content, idempotent: true }); return; }
        const prepared = prepareRequest(rec.request, alloc.allocation, frame, level);
        ledger.append({ kind: 'prepared', at: prepared.createdAt, requestId: body.id, prepared, frameRef: frameReference(frame) });
        json(res, 200, { ok: true, level, content: prepared.content });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/resurface') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { id?: string };
        if (!body.id) throw new Error('id required');
        const events = ledger.all();
        if (rejectIfArchived(events, res, body.id)) return;
        if (terminalStates(events).get(body.id) === 'open') { json(res, 200, { ok: true, idempotent: true }); return; }
        ledger.append({ kind: 'resurface', at: new Date().toISOString(), requestId: body.id });
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/pull-now') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { id?: string };
        if (!body.id) throw new Error('id required');
        const id = body.id;
        const events = ledger.all();
        if (rejectIfArchived(events, res, id)) return;
        const allocationEvent = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(id));
        if (!allocationEvent) throw new Error('allocation not found');
        const latest = allocationEvent.allocation;
        // A pull-now is idempotent only while it is still the latest intent. If a later Defer exists,
        // the user is asking to pull again; append a fresh revision so ledger order returns it to focus.
        let laterDefer = false;
        for (let i = events.lastIndexOf(allocationEvent) + 1; i < events.length; i++) {
          const ev = events[i];
          if (ev.kind === 'defer' && ev.requestId === id) { laterDefer = true; break; }
        }
        if (latest.pulledNow && !laterDefer) { json(res, 200, { ok: true, pulled: true, revision: latest.revision, idempotent: true }); return; }
        const requestEvent = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === id);
        if (!requestEvent) throw new Error('request not found');
        const frame = loadUiFrame();
        const now = new Date();
        // Pull-now must turn a no-attention accept (or any non-accept) into a real delivered obligation.
        const needsDelivery = latest.disposition !== 'accept' || isNoAttention(latest);
        const next: Allocation = needsDelivery
          ? { ...latest, disposition: 'accept', form: 'now', visibility: 'surfaced', pulledNow: true, revision: (latest.revision ?? 1) + 1, reason: 'user pull now', decidedAt: now.toISOString() }
          : { ...latest, pulledNow: true, revision: (latest.revision ?? 1) + 1, decidedAt: now.toISOString() };
        if (needsDelivery) { delete next.windowId; delete next.windowDate; }
        delete next.cutRef;
        delete next.learningOptimizationId; // user action, not a learning use

        const distinction = attachDistinction(requestEvent.request, frame, next, 'human');
        ledger.append({ kind: 'allocation', at: next.decidedAt, allocation: next });
        ledger.append({ kind: 'distinction', at: distinction.at, distinction });
        json(res, 200, { ok: true, pulled: true, revision: next.revision });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/unpull') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { id?: string };
        if (!body.id) throw new Error('id required');
        const id = body.id;
        const events = ledger.all();
        if (rejectIfArchived(events, res, id)) return;
        const allocs = events.filter((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(id));
        if (!allocs.length) throw new Error('allocation not found');
        const latest = allocs[allocs.length - 1].allocation;
        if (!latest.pulledNow) {
          let lastAllocIdx = -1;
          let lastUnpullIdx = -1;
          for (let i = 0; i < events.length; i++) {
            const ev = events[i];
            if (ev.kind === 'allocation' && ev.allocation.requestIds.includes(id)) lastAllocIdx = i;
            else if (ev.kind === 'unpull' && ev.requestId === id) lastUnpullIdx = i;
          }
          // Ledger order, not timestamps: an unpull wins only when it came after the latest allocation.
          if (lastUnpullIdx > lastAllocIdx) { json(res, 200, { ok: true, restored: true, revision: latest.revision, idempotent: true }); return; }
          json(res, 400, { error: 'item was not pulled now' }); return;
        }
        let previous: Allocation | undefined;
        for (const e of allocs) {
          const a = e.allocation;
          if ((a.revision ?? 1) >= (latest.revision ?? 1)) continue;
          if (!previous || (a.revision ?? 1) > (previous.revision ?? 1)) previous = a;
        }
        if (!previous) throw new Error('previous allocation not found');
        const requestEvent = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === id);
        if (!requestEvent) throw new Error('request not found');
        const frame = loadUiFrame();
        const now = new Date();
        const restored: Allocation = { ...previous, revision: (latest.revision ?? 1) + 1, decidedAt: now.toISOString() };
        delete restored.pulledNow;
        delete restored.cutRef;
        delete restored.learningOptimizationId; // user unpull restore, not a learning use

        const distinction = attachDistinction(requestEvent.request, frame, restored, 'human');
        ledger.append({ kind: 'allocation', at: restored.decidedAt, allocation: restored });
        ledger.append({ kind: 'distinction', at: distinction.at, distinction });
        ledger.append({ kind: 'unpull', at: now.toISOString(), requestId: id });
        json(res, 200, { ok: true, restored: true, revision: restored.revision });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/archive') {
        if (!requireAuth(req, res)) return;
        let rawBody: any;
        try { rawBody = JSON.parse(await readBody(req)); } catch { json(res, 400, { ok: false, error: 'invalid JSON body', code: 'invalid_body' }); return; }
        const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {};
        const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
        if (!requestId) { json(res, 400, { ok: false, error: 'requestId required', code: 'archive_request_required' }); return; }
        if (body.confirm !== true) {
          const preview = previewArchive({ ledger, requestId, broker: opts.dshApprovalBroker });
          if (!preview.ok) {
            if (preview.code === 'archive_readonly_held') { json(res, 409, { ok: false, error: 'legacy held records are read-only', code: preview.code }); return; }
            json(res, 404, { ok: false, error: 'request not found', code: preview.code });
            return;
          }
          json(res, 200, { preview: true, ...preview });
          return;
        }
        if (typeof body.selectionHash !== 'string' || !body.selectionHash) { json(res, 409, { ok: false, error: 'selection changed; preview again', code: 'archive_selection_changed' }); return; }
        const result = confirmArchive({ ledger, requestId, selectionHash: body.selectionHash, broker: opts.dshApprovalBroker });
        if (!result.ok) {
          json(res, result.status, {
            ok: false, error: result.code, code: result.code,
            ...(result.code === 'archive_blocked' ? { blockers: result.blockers } : {}),
            ...(result.code === 'archive_selection_changed' ? { selectionHash: result.selectionHash } : {}),
          });
          return;
        }
        json(res, 200, { ...result });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/window-arrivals') {
        if (!requireAuth(req, res)) return;
        await readBody(req).catch(() => '');
        let frame: Frame | null = null;
        try { frame = loadUiFrame(); } catch {}
        const materialized = materializeWindowArrivals(ledger, frame, new Date());
        json(res, 200, { ok: true, ...materialized });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/inbox') {
        let frame: any = null;
        try { frame = loadUiFrame(); } catch {}
        const allItems = inboxItems(ledger, frame ?? undefined, new Date());
        const items = allItems.filter(i => i.deliveryState.due);
        const scheduled = allItems.filter(i => !i.deliveryState.due);
        const deep = items.filter(i => !isGlanceState(i.deliveryState, i.allocation));
        const glance = items.filter(i => isGlanceState(i.deliveryState, i.allocation));
        const listed = listedItems(ledger, frame);
        const autoHandled = autoHandledItems(ledger);
        const surface = surfacePayload(ledger, frame, new Date());
        const channel = agentosChannel();
        const pendingViews = pendingViewMap(opts.dshApprovalBroker);
        const unavailableViews = pendingUnavailableViewMap(ledger, opts.dshApprovalBroker, channel);
        const withPending = (arr: any[]) => arr.map((item: any) => {
          const pendingAction = pendingViews.get(item.id);
          const pendingUnavailable = unavailableViews.get(item.id);
          if (!pendingAction && !pendingUnavailable) return item;
          return { ...item, ...(pendingAction ? { pendingAction } : {}), ...(pendingUnavailable ? { pendingUnavailable } : {}) };
        });
        const surfaceWithPending = withPendingInSurface(surface, opts.dshApprovalBroker, ledger, frame ?? undefined, new Date());
        withPendingUnavailable(surfaceWithPending, ledger, opts.dshApprovalBroker, channel);
        withBridgeChoiceViews(surfaceWithPending, ledger, opts.sourcesPath);
        const attachDueChoices = (arr: any[]) => attachBridgeChoiceToDueItems(withPending(arr), ledger, opts.sourcesPath);
        // Legacy arrays remain for clients of the pre-N6 API, but now follow the positive classifier:
        // items=due (focus/glance), deep/glance=current-window split, scheduled=not due (upcoming|missed),
        // listed=digest, autoHandled=handled. New clients should use surface.groups/counts.
        const legacyMetrics = summarize(ledger.all());
        legacyMetrics.pending =
          surfaceWithPending.counts.focus + surfaceWithPending.counts.glance +
          surfaceWithPending.counts.upcoming + surfaceWithPending.counts.missed;
        json(res, 200, { items: attachDueChoices(items), deep: attachDueChoices(deep), glance: attachDueChoices(glance), scheduled: withPending(scheduled), listed, autoHandled, surface: surfaceWithPending, counts: surfaceWithPending.counts, metrics: legacyMetrics, channels: { agentos: channel } });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/digest') {
        json(res, 200, summarize(ledger.all()));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/act') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { id?: string; edited?: boolean; editedText?: string; override?: boolean; form?: Form };
        if (!body.id) throw new Error('id required');
        const id = body.id;
        const frame = loadUiFrame();
        const events = ledger.all();
        if (rejectIfArchived(events, res, id)) return;
        const allocation = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(id));
        const preparedEvent = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === id);
        let lastActIdx = -1;
        let lastResurfaceIdx = -1;
        let lastDeliveryIdx = -1;
        let lastAllocationIdx = -1;
        let lastDeferIdx = -1;
        let lastDelivery: Extract<LedgerEvent, { kind: 'delivery' }> | undefined;
        for (let i = 0; i < events.length; i++) {
          const ev = events[i];
          if (ev.kind === 'acted' && ev.requestId === id) lastActIdx = i;
          else if (ev.kind === 'resurface' && ev.requestId === id) lastResurfaceIdx = i;
          else if (ev.kind === 'delivery' && ev.requestId === id) { lastDeliveryIdx = i; lastDelivery = ev; }
          else if (ev.kind === 'allocation' && ev.allocation.requestIds.includes(id)) lastAllocationIdx = i;
          else if (ev.kind === 'defer' && ev.requestId === id) lastDeferIdx = i;
        }
        // Use ledger order, not timestamps: act → resurface → act within the same millisecond must allow the second act.
        if (lastActIdx >= 0 && lastResurfaceIdx < lastActIdx) {
          const lastAct = events[lastActIdx];
          if (lastAct.kind === 'acted') { json(res, 200, { ok: true, form: lastAct.form, override: lastAct.override === true, idempotent: true }); return; }
        }
        let formRaw: unknown = body.form;
        if (formRaw === undefined) {
          // Once delivered, keep its recorded budget form unless a later allocation/defer/resurface started a new state.
          if (lastDelivery && lastDeliveryIdx > lastResurfaceIdx && lastDeliveryIdx > lastAllocationIdx && lastDeliveryIdx > lastDeferIdx) formRaw = lastDelivery.form;
          if (formRaw === undefined) {
            const currentItem = surfacePayload(ledger, frame, new Date()).groups.flatMap((g: any) => g.items).find((i: any) => i.id === id);
            formRaw = currentItem?.allocation ? windowArrivalForm(currentItem.allocation, currentItem.deliveryState) : defaultActForm(allocation?.allocation);
          }
        }
        if (!isDeliveryForm(formRaw)) { json(res, 400, { error: 'invalid form' }); return; }
        const form = formRaw;
        const alreadyDelivered = lastDelivery !== undefined;
        // N3 W4: edited is derived only by comparing the full trimmed editedText with the latest prepared content.
        // The client-supplied edited boolean is ignored on HTTP (the CLI's direct-ledger --edited boolean is separate).
        const hasEditedText = typeof body.editedText === 'string';
        const trimmedEditedFull = hasEditedText ? body.editedText!.trim() : undefined;
        const editedValue = hasEditedText && preparedEvent !== undefined
          ? trimmedEditedFull !== preparedEvent.prepared.content.trim()
          : false;
        // Compare before the storage cap: an unchanged 5k-char draft is not an edit. Store at most 4000 chars.
        // Cleared text ('' after trim) still counts as an edit but there is no text to persist.
        const editedText = editedValue && trimmedEditedFull ? trimmedEditedFull.slice(0, 4000) : undefined;
        const check = canDeliver(events, frame, form, new Date(), allocation?.allocation.bucket);
        const override = body.override === true;
        if (!alreadyDelivered && !check.ok && !override) {
          ledger.append({ kind: 'delivery_blocked', at: new Date().toISOString(), requestId: id, form, reason: check.reason ?? 'budget', spend: check.spend });
          json(res, 409, { error: check.reason ?? 'budget exhausted', spend: check.spend, form });
          return;
        }
        const actedAt = new Date().toISOString();
        const overrideValue = alreadyDelivered ? override : override || !check.ok;
        const editedPayload = { edited: editedValue, ...(editedText !== undefined ? { editedText } : {}) };
        if (!alreadyDelivered) ledger.append({ kind: 'delivery', at: actedAt, requestId: id, form, ...editedPayload, override: overrideValue, pack: preparedEvent?.prepared.pack });
        ledger.append({ kind: 'acted', at: actedAt, requestId: id, form, ...editedPayload, override: overrideValue, pack: preparedEvent?.prepared.pack });
        json(res, 200, { ok: true, form, override: overrideValue, edited: editedValue, ...(editedText !== undefined ? { editedText } : {}) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/resolution') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { requestId?: string; verb?: string; answers?: unknown; override?: boolean };
        if (!body.requestId || typeof body.requestId !== 'string') { json(res, 400, { error: 'requestId required' }); return; }
        if (rejectIfArchived(ledger.all(), res, body.requestId)) return;
        if (body.answers !== undefined) {
          if (body.verb !== undefined) { json(res, 400, { error: 'send verb or answers, not both' }); return; }
          const questionResult = opts.dshApprovalBroker?.resolveQuestion(body.requestId, body.answers);
          if (!questionResult) { json(res, 404, { error: 'no approval broker' }); return; }
          if (!questionResult.ok) {
            if (questionResult.reason === 'unknown') json(res, 404, { error: 'no pending question' });
            else json(res, 400, { error: questionResult.error ?? 'invalid answers' });
            return;
          }
          json(res, 200, { ok: true, requestId: body.requestId, outcome: 'answered', answers: questionResult.answers });
          return;
        }
        if (!body.verb) { json(res, 400, { error: 'requestId and verb or answers required' }); return; }
        if (opts.dshApprovalBroker?.has(body.requestId)) {
          const result = opts.dshApprovalBroker.resolve(body.requestId, body.verb);
          if (!result.ok) {
            json(res, result.reason === 'invalid' ? 400 : 404, { error: result.reason === 'invalid' ? 'invalid verb' : 'no pending approval' });
            return;
          }
          json(res, 200, { ok: true, requestId: body.requestId, verb: body.verb, outcome: result.outcome });
          return;
        }
        // AgentOS (harness-os) has no public decision writeback interface: fail closed, never POST,
        // never append a ledger resolution. The user handles the dispatch in AgentOS itself.
        const events = ledger.all();
        const agentosRequest = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === body.requestId)?.request;
        if (agentosRequest && (agentosRequest.source === 'agentos' || agentosSourceRef(agentosRequest))) {
          json(res, 503, {
            ok: false, requestId: body.requestId, capability: AGENTOS_DECISION_CAPABILITY,
            code: 'unsupported', status: 'unavailable',
            error: AGENTOS_DECISION_UNSUPPORTED_REASON + '。' + AGENTOS_DECISION_HANDOFF + '。',
            reason: AGENTOS_DECISION_UNSUPPORTED_REASON, handoff: AGENTOS_DECISION_HANDOFF,
          });
          return;
        }
        const bridgeRequest = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === body.requestId)?.request;
        if (bridgeRequest && isBridgeChoiceSource(bridgeRequest, opts.sourcesPath)) {
          let bridgeFrame: Frame;
          try { bridgeFrame = loadUiFrame(); } catch {
            json(res, 409, { ok: false, requestId: body.requestId, capability: 'bridge.choice', code: 'frame_unavailable', error: 'frame could not be loaded' });
            return;
          }
          const now = new Date();
          let deliveryForm: Form | undefined;
          try {
            const currentItem = surfacePayload(ledger, bridgeFrame, now).groups.flatMap((g: any) => g.items).find((i: any) => i.id === body.requestId);
            if (currentItem?.allocation) deliveryForm = windowArrivalForm(currentItem.allocation, currentItem.deliveryState);
          } catch {}
          const result = resolveBridgeChoice({
            ledger, sourcesPath: opts.sourcesPath, requestId: body.requestId, verb: body.verb,
            frame: bridgeFrame, now, ...(deliveryForm ? { deliveryForm } : {}),
            override: body.override === true,
          });
          if (!result.ok) {
            json(res, result.status, { ok: false, requestId: body.requestId, capability: 'bridge.choice', code: result.code, error: result.error });
            return;
          }
          json(res, 200, result);
          return;
        }
        if (!opts.dshApprovalBroker) { json(res, 404, { error: 'no approval broker' }); return; }
        json(res, 404, { error: 'no pending approval' });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/dsh/reply') {
        if (!requireAuth(req, res)) return;
        let body: any;
        try { body = JSON.parse(await readBody(req)); } catch { json(res, 400, { error: 'invalid JSON body' }); return; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) { json(res, 400, { error: 'invalid body' }); return; }
        const replyTargetId = body.requestId ?? body.itemId ?? body.id;
        if (typeof replyTargetId === 'string' && replyTargetId && rejectIfArchived(ledger.all(), res, replyTargetId)) return;
        // The DSH host plugin only polls replies while the DSH source is enabled. Accepting a reply
        // here with the source disabled would create a submitted outbox record that can never deliver.
        if (!isSourceEnabled('dsh', opts.sourcesPath)) { json(res, 409, { error: 'DSH source is disabled' }); return; }
        const result = requestDshReply(ledger, {
          itemId: body.requestId ?? body.itemId ?? body.id,
          sessionId: body.sessionId,
          text: body.text,
          replyId: body.replyId,
        });
        if (!result.ok) {
          json(res, result.status ?? 400, { error: result.error ?? 'invalid reply', ...(result.replyId ? { replyId: result.replyId } : {}) });
          return;
        }
        json(res, 200, { ok: true, replyId: result.reply?.replyId, reply: result.reply, idempotent: result.idempotent === true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/claude/reply') {
        if (!requireAuth(req, res)) return;
        let body: any;
        try { body = JSON.parse(await readBody(req)); } catch { json(res, 400, { error: 'invalid JSON body' }); return; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) { json(res, 400, { error: 'invalid body' }); return; }
        const replyTargetId = body.requestId ?? body.itemId ?? body.id;
        if (typeof replyTargetId === 'string' && replyTargetId && rejectIfArchived(ledger.all(), res, replyTargetId)) return;
        if (!opts.claudeReplyRunner) { json(res, 503, { error: 'Claude reply runner unavailable' }); return; }
        if (!isSourceEnabled('claude', opts.sourcesPath)) { json(res, 409, { error: 'Claude source is disabled' }); return; }
        const result = requestClaudeReply(ledger, {
          itemId: body.requestId ?? body.itemId ?? body.id,
          sessionId: body.sessionId,
          text: body.text,
          replyId: body.replyId,
        });
        if (!result.ok) {
          json(res, result.status ?? 400, { error: result.error ?? 'invalid reply', ...(result.replyId ? { replyId: result.replyId } : {}) });
          return;
        }
        if (result.reply && result.idempotent !== true && result.reply.state === 'submitting') {
          void Promise.resolve(opts.claudeReplyRunner.start(result.reply.replyId)).catch((error: unknown) => {
            console.error('[attentiond] Claude reply runner failed to start: ' + (error instanceof Error ? error.message : String(error)));
          });
        }
        json(res, 200, { ok: true, replyId: result.reply?.replyId, reply: result.reply, idempotent: result.idempotent === true, ...(result.retry ? { retry: true } : {}) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/codex/reply') {
        if (!requireAuth(req, res)) return;
        let body: any;
        try { body = JSON.parse(await readBody(req)); } catch { json(res, 400, { error: 'invalid JSON body', code: 'invalid_request' }); return; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) { json(res, 400, { error: 'invalid body', code: 'invalid_request' }); return; }
        const replyTargetId = body.requestId ?? body.itemId ?? body.id;
        if (typeof replyTargetId === 'string' && replyTargetId && rejectIfArchived(ledger.all(), res, replyTargetId)) return;
        if (!opts.codexReplyRunner) { json(res, 503, { error: 'Codex reply runner unavailable', code: 'unavailable' }); return; }
        if (!isSourceEnabled('codex', opts.sourcesPath)) { json(res, 409, { error: 'Codex source is disabled', code: 'source_disabled' }); return; }
        if (!opts.codexReplyRunner.isAttached()) { json(res, 503, { error: 'Codex app-server is not attached', code: 'not_attached' }); return; }
        const result = requestCodexReply(ledger, {
          itemId: replyTargetId,
          sessionId: body.sessionId,
          text: body.text,
          replyId: body.replyId,
        }, new Date(), {
          // Legacy transcripts without a rollout thread id: unique live thread.sessionId mapping only.
          resolveThreadId: (_request, sessionId) => opts.codexReplyRunner!.resolveThreadId(sessionId),
        });
        if (!result.ok) {
          // Replays/follow-ups that resolve to an existing record keep the outcome contract: a persisted
          // unconfirmed reply is never a plain error. Same top-level fields as a fresh unconfirmed send,
          // with the record's own errorCode; the runner is never started again here.
          const existing = result.replyId ? latestCodexRepliesById(ledger.all()).get(result.replyId) : undefined;
          if (existing && existing.state === 'unconfirmed') {
            json(res, 409, {
              ok: false,
              error: existing.error ?? result.error ?? 'Codex reply outcome is unconfirmed; it may have been sent — check Codex before sending again',
              // A legacy/corrupt unconfirmed record may lack errorCode: use the stable fallback, never
              // the replay operation code (reply_unconfirmed / item_already_replied).
              code: existing.errorCode ?? 'turn_start_unconfirmed',
              replyId: existing.replyId, reply: existing, idempotent: false, retryable: false, unconfirmed: true,
            });
            return;
          }
          json(res, result.status ?? 400, {
            // A terminal failed record replay is also never an implicit 'ok'; keep the record for the caller.
            ...(existing && existing.state === 'failed' ? { ok: false, reply: existing, retryable: isRetryableCodexReply(existing) } : {}),
            error: result.error ?? 'invalid reply',
            ...(result.code ? { code: result.code } : {}),
            ...(result.replyId ? { replyId: result.replyId } : {}),
          });
          return;
        }
        let reply = result.reply;
        const idempotent = result.idempotent === true;
        if (reply && !idempotent && reply.state === 'submitting') {
          let started: { ok: boolean; status?: number; code?: string; error?: string } | undefined;
          try { started = await opts.codexReplyRunner.start(reply.replyId); }
          catch (error: unknown) {
            started = { ok: false, status: 500, code: 'turn_start_unconfirmed', error: 'Codex reply outcome is unconfirmed' };
          }
          const latest = latestCodexRepliesById(ledger.all()).get(reply.replyId);
          if (latest) reply = latest;
          if (reply && reply.state === 'failed') {
            json(res, started?.status ?? codexReplyErrorStatus(reply.errorCode) ?? 409, {
              ok: false, error: reply.error ?? started?.error ?? 'Codex reply failed',
              code: reply.errorCode ?? started?.code, replyId: reply.replyId, reply, idempotent: false,
              retryable: isRetryableCodexReply(reply),
            });
            return;
          }
          if (reply && reply.state === 'unconfirmed') {
            // An unconfirmed send may have reached Codex. It is never reported as success: non-2xx,
            // ok:false, an explicit top-level code and retryable:false (no automatic or same-id resend).
            json(res, 409, {
              ok: false,
              error: reply.error ?? started?.error ?? 'Codex reply outcome is unconfirmed; it may have been sent — check Codex before sending again',
              code: reply.errorCode ?? started?.code ?? 'turn_start_unconfirmed',
              replyId: reply.replyId, reply, idempotent: false, retryable: false, unconfirmed: true,
            });
            return;
          }
          if (!reply || reply.state === 'submitting') {
            json(res, 500, {
              ok: false, error: 'Codex reply outcome is unconfirmed', code: started?.code ?? 'turn_start_unconfirmed',
              replyId: reply?.replyId, ...(reply ? { reply } : {}), idempotent: false, retryable: false, unconfirmed: true,
            });
            return;
          }
        }
        json(res, 200, { ok: true, replyId: reply?.replyId, reply, idempotent, ...(result.retry ? { retry: true } : {}) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/defer') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { id?: string; reason?: string; until?: string };
        if (!body.id) throw new Error('id required');
        const events = ledger.all();
        if (rejectIfArchived(events, res, body.id)) return;
        if (!events.some(e => e.kind === 'request_received' && e.request.id === body.id)) throw new Error('request not found');
        const invalidAattn = (e: LedgerEvent): boolean => e.kind === 'resolution' && e.resolution.by === 'a_attn' && e.resolution.status === 'succeeded' && e.resolution.authorization?.allowed !== true;
        const surfaceTerminal = events.some(invalidAattn) ? terminalStates(events.filter(e => !invalidAattn(e))).get(body.id) : terminalStates(events).get(body.id);
        const latestResolution = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === body.id);
        const aattnHandled = !!(latestResolution && latestResolution.resolution.by === 'a_attn' && latestResolution.resolution.status === 'succeeded' && latestResolution.resolution.authorization?.allowed === true);
        if (aattnHandled || surfaceTerminal === 'ignored' || surfaceTerminal === 'resolved' || surfaceTerminal === 'delivered') {
          json(res, 409, { error: 'request already handled or closed' });
          return;
        }
        if (surfaceTerminal === 'deferred') {
          // pull-now does not rewrite terminal state. If a pulledNow allocation is newer than the last defer,
          // this Defer is a real new decision (ledger order), so append it instead of returning idempotent.
          let lastDefer = -1;
          let lastAlloc = -1;
          for (let i = 0; i < events.length; i++) {
            const ev = events[i];
            if (ev.kind === 'defer' && ev.requestId === body.id) lastDefer = i;
            else if (ev.kind === 'allocation' && ev.allocation.requestIds.includes(body.id)) lastAlloc = i;
          }
          const lastAllocEvent = lastAlloc >= 0 ? events[lastAlloc] : undefined;
          const pulledAfterDefer = !!(lastAllocEvent && lastAllocEvent.kind === 'allocation' && lastAllocEvent.allocation.pulledNow === true && lastAlloc > lastDefer);
          const existing = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'defer' }> => e.kind === 'defer' && e.requestId === body.id);
          // A promised return that has arrived puts the item back into focus; Defer is then a real new decision.
          const existingUntilMs = existing?.until ? Date.parse(existing.until) : NaN;
          const deferReturnDue = Number.isFinite(existingUntilMs) && existingUntilMs <= Date.now();
          if (!pulledAfterDefer && !deferReturnDue) {
            json(res, 200, { ok: true, idempotent: true, reason: existing?.reason, until: existing?.until });
            return;
          }
        }
        ledger.append({ kind: 'defer', at: new Date().toISOString(), requestId: body.id, reason: body.reason ?? 'deferred from UI', until: body.until });
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/ignore') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { id?: string };
        if (!body.id) throw new Error('id required');
        const events = ledger.all();
        if (rejectIfArchived(events, res, body.id)) return;
        if (!events.some(e => e.kind === 'request_received' && e.request.id === body.id)) throw new Error('request not found');
        if (terminalStates(events).get(body.id) === 'ignored') { json(res, 200, { ok: true, idempotent: true }); return; }
        ledger.append({ kind: 'ignore', at: new Date().toISOString(), requestId: body.id });
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/regret') {
        json(res, 410, { error: 'manual regret enum is retired; use GET /api/learning for inferred signals' });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/execute') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { id?: string };
        if (!body.id) throw new Error('id required');
        if (rejectIfArchived(ledger.all(), res, body.id)) return;
        const prepared = [...ledger.all()].reverse().find((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === body.id);
        if (!prepared) throw new Error('no prepared draft');
        const result = executeDraft(body.id, prepared.prepared, { ...DEFAULT_ACT_POLICY, workspace: opts.workspace ?? DEFAULT_ACT_POLICY.workspace }, ledger);
        json(res, result.status === 'executed' ? 200 : 403, result);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/sources') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { id?: string; enabled?: boolean };
        if (!body.id) throw new Error('id required');
        if (body.enabled === true) enableSource(body.id, true, opts.sourcesPath);
        else if (body.enabled === false) disableSource(body.id, opts.sourcesPath);
        else throw new Error('enabled must be true or false');
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/sources/remove') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { id?: string; confirm?: boolean };
        if (!body.id) throw new Error('id required');
        if (body.id === 'codex' || body.id === 'claude') throw new Error('built-in source cannot be removed');
        if (body.confirm !== true) throw new Error('confirmation required');
        removeSource(body.id, true, opts.sourcesPath);
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/frame/draft') {
        if (!requireAuth(req, res)) return;
        const rawBody = await readBody(req);
        let parsedBody: any = {};
        if (rawBody.trim()) {
          try { parsedBody = JSON.parse(rawBody); } catch { throw new Error('invalid JSON body'); }
        }
        const body = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) ? parsedBody as Record<string, unknown> : {};
        const input = {
          goal: typeof body.goal === 'string' ? body.goal : '',
          doneWhen: typeof body.doneWhen === 'string' ? body.doneWhen : '',
          never: Array.isArray(body.never) ? body.never.map(v => String(v)) : [],
          outOfScope: Array.isArray(body.outOfScope) ? body.outOfScope.map(v => String(v)) : [],
          advanced: typeof body.advanced === 'string' ? body.advanced : (typeof body.advancedText === 'string' ? body.advancedText : ''),
        };
        const frame = loadUiFrame();
        try {
          const draft = await draftFrame(frame, ledger.all(), { ledger, input, judgeModel: opts.judgeModel, prepareModel: opts.prepareModel });
          json(res, 200, draft);
        } catch (error) {
          if (error instanceof FrameDraftError) {
            json(res, error.code === 'model-failed' || error.code === 'invalid-model-output' ? 502 : 400, { error: error.message, code: error.code });
            return;
          }
          throw error;
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/frame/parse-contract') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { text?: unknown };
        if (typeof body.text !== 'string' || !body.text.trim()) throw new Error('text is required');
        const frame = loadUiFrame();
        try {
          const contract = await parseFrameContract(body.text, frame, { ledger, judgeModel: opts.judgeModel, prepareModel: opts.prepareModel });
          json(res, 200, { ok: true, contract });
        } catch (error) {
          if (error instanceof FrameDraftError) {
            json(res, error.code === 'model-failed' || error.code === 'invalid-model-output' ? 502 : 400, { error: error.message, code: error.code });
            return;
          }
          throw error;
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/frame/init') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { goal?: string; doneWhen?: string; never?: string[]; outOfScope?: string[]; windows?: any[]; budget?: Record<string, number>; priorityRules?: any[]; quiet?: any[]; allocation?: Record<string, unknown>; autonomy?: any; preset?: string };
        const presetId = typeof body.preset === 'string' ? body.preset.trim() : '';
        const general = presetId === GENERAL_FRAME_PRESET.id;
        const goalText = body.goal?.trim() || (general ? GENERAL_FRAME_PRESET.goal : '');
        const doneWhenText = body.doneWhen?.trim() || (general ? GENERAL_FRAME_PRESET.doneWhen : '');
        if (!goalText || !doneWhenText) throw new Error('goal and doneWhen are required');
        const target = opts.framePath ?? defaultFramePath();
        const beforeText = readFileSync(target, 'utf8');
        const current = parseFrameContent(beforeText);
        if (!isBootstrapFrame(current)) {
          json(res, 409, { error: 'frame already customized' });
          return;
        }
        let initAutonomy = body.autonomy === undefined || body.autonomy === null ? undefined : normalizeAutonomy(body.autonomy);
        if (body.autonomy !== undefined && body.autonomy !== null && !initAutonomy) throw new Error('autonomy must be {level:0|1|2|3, evidence?:{samples,regretRate,note}}');
        if (initAutonomy) initAutonomy = withDerivedAutonomyEvidence(initAutonomy, ledger.all(), new Date());
        const neverInput = Array.isArray(body.never) ? body.never.map(v => String(v).trim()).filter(Boolean) : undefined;
        const outOfScopeInput = Array.isArray(body.outOfScope) ? body.outOfScope.map(v => String(v).trim()).filter(Boolean) : undefined;
        let nextText = frameTemplate({ goal: goalText, doneWhen: doneWhenText, never: neverInput && neverInput.length ? neverInput : (general ? [...GENERAL_FRAME_PRESET.never] : undefined), outOfScope: outOfScopeInput && outOfScopeInput.length ? outOfScopeInput : (general ? [...GENERAL_FRAME_PRESET.outOfScope] : undefined), bootstrap: false, ...(general ? { preset: GENERAL_FRAME_PRESET.id } : {}) });
        if (body.windows !== undefined || body.budget !== undefined || body.priorityRules !== undefined || body.quiet !== undefined || body.allocation !== undefined || initAutonomy !== undefined) {
          nextText = updateFrameContent(nextText, { windows: Array.isArray(body.windows) ? body.windows : undefined, budget: body.budget, priorityRules: Array.isArray(body.priorityRules) ? body.priorityRules : undefined, quiet: Array.isArray(body.quiet) ? body.quiet : undefined, allocation: body.allocation, autonomy: initAutonomy });
        }
        const created = parseFrameContent(nextText);
        const initEvents: LedgerEvent[] = [{ kind: 'frame_changed', at: new Date().toISOString(), version: created.version, reason: 'frame initialized' }];
        if (initAutonomy !== undefined) {
          const change = autonomyChange(current.autonomy, created.autonomy);
          initEvents.push({ kind: 'autonomy', at: new Date().toISOString(), action: change.action, level: effectiveAutonomyLevel(created), evidence: created.autonomy?.evidence, actionGrants: created.autonomy?.actionGrants, addedActionGrants: change.added, removedActionGrants: change.removed, by: 'user' });
        }
        commitFrameWithAudit(ledger, target, beforeText, nextText, initEvents);
        json(res, 200, { ok: true, version: created.version });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/memory') {
        const now = new Date();
        const allMemories = deriveMemories(ledger.all(), now);
        const onlyActive = url.searchParams.get('status') === 'active';
        const shown = onlyActive ? allMemories.filter(m => m.status === 'active') : allMemories;
        const holds: Array<{ capability: string; memoryId: string; source: string; class?: string; kind?: string; expiresAt: string; reason: string }> = [];
        for (const m of allMemories) {
          if (m.status !== 'active' || m.claim.topic !== 'autonomy') continue;
          holds.push({
            capability: m.claim.capability, memoryId: m.id, source: m.scope.source,
            ...(m.scope.class !== undefined ? { class: m.scope.class } : {}),
            ...(m.scope.kind !== undefined ? { kind: m.scope.kind } : {}),
            expiresAt: m.expiresAt,
            reason: 'recent user action contradicted autonomous handling',
          });
        }
        const itemView = (m: AutonomyMemoryItem) => ({
          id: m.id, topic: m.topic, scope: m.scope, claim: m.claim, status: m.status,
          supportCount: m.support.filter(ref => !ref.selfExposed).length,
          contraCount: m.contra.length,
          lastEvidenceAt: m.lastEvidenceAt, expiresAt: m.expiresAt,
          ...(m.admittedAt ? { admittedAt: m.admittedAt } : {}),
          ...(m.acknowledgedAt ? { acknowledgedAt: m.acknowledgedAt } : {}),
          ...(m.retiredAt ? { retiredAt: m.retiredAt } : {}),
          evidenceRefs: [...m.support, ...m.contra].map(ref => ({
            ref: ref.ref, requestId: ref.requestId, at: ref.at, signal: ref.signal, stance: ref.stance,
            ...(ref.selfExposed ? { selfExposed: true } : {}),
          })),
        });
        json(res, 200, { generatedAt: now.toISOString(), items: shown.map(itemView), holds });
        return;
      }
      if (req.method === 'POST' && (url.pathname === '/api/memory/ack' || url.pathname === '/api/memory/retire')) {
        if (!requireAuth(req, res)) return;
        const action: 'ack' | 'retire' = url.pathname.endsWith('/retire') ? 'retire' : 'ack';
        const body = JSON.parse(await readBody(req)) as { id?: string; confirm?: boolean };
        if (!body.id) { json(res, 400, { error: 'id required' }); return; }
        if (action === 'retire' && body.confirm !== true) { json(res, 400, { error: 'confirmation required' }); return; }
        const allMemories = deriveMemories(ledger.all(), new Date());
        if (!allMemories.some(m => m.id === body.id)) { json(res, 404, { error: 'memory not found: ' + body.id }); return; }
        const at = new Date().toISOString();
        ledger.append({ kind: 'memory_feedback', at, memoryId: body.id, action, by: 'user' });
        json(res, 200, { ok: true, id: body.id, action, at });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/autonomy') {
        const f = loadUiFrame();
        const now = new Date();
        json(res, 200, describeAutonomy(f, ledger.all(), now, autonomyCalibrationView(deriveMemories(ledger.all(), now)), attentionReadinessForFrame(f)));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/learning') {
        const events = ledger.all();
        const inferred = inferActionRegrets(events);
        let learningFrame: Frame | undefined;
        try { learningFrame = loadUiFrame(); } catch {}
        json(res, 200, { inferred, summary: summarizeLearning(inferred), proposals: listLearningProposals(events, new Date(), { frame: learningFrame }), useSummary: learningUseSummary(events) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/learning/optimize') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { proposalId?: string; confirm?: boolean; days?: number };
        if (body.confirm !== true) throw new Error('confirmation required');
        if (!body.proposalId) throw new Error('proposalId required');
        const frame = loadUiFrame();
        const proposals = listLearningProposals(ledger.all(), new Date(), { frame });
        const proposal = proposals.find(p => p.id === body.proposalId);
        if (!proposal) throw new Error('proposal not found: ' + body.proposalId);
        const applyError = learningApplyError(proposal); if (applyError) throw new Error(applyError);
        const now = new Date();
        const rec = startLearningOptimization(proposal, { events: ledger.all(), frame, now, days: body.days });
        for (const event of learningSupersedeEvents(ledger.all(), proposal, now)) ledger.append(event);
        ledger.append(learningAppliedEvent(rec, proposal, now));
        json(res, 200, rec);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/learning/verify') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { id?: string; confirm?: boolean };
        if (body.confirm !== true) throw new Error('confirmation required');
        if (!body.id) throw new Error('id required');
        const frame = loadUiFrame();
        const rec = verifyLearningOptimization(body.id, { events: ledger.all(), frame, now: new Date() });
        json(res, 200, rec);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/learning/revoke') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { id?: string; confirm?: boolean };
        if (body.confirm !== true) throw new Error('confirmation required');
        if (!body.id) throw new Error('id required');
        const revocation = learningRevocationEvent(body.id, { events: ledger.all(), now: new Date() });
        ledger.append(revocation);
        json(res, 200, { ok: true, optimizationId: body.id, revokedAt: revocation.at });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/policies') {
        const f = loadUiFrame();
        const lib = loadPolicies(opts.policiesPath ?? process.env.HOZO_POLICIES ?? policiesPath());
        const events = ledger.all();
        const stats = policyHitStats(events);
        const outcomes = policyOutcomeStats(events);
        const confirmed = confirmedPolicyIds(f);
        const health = policyHealth(lib, f, stats, new Date());
        const effective = new Set(health.effective);
        json(res, 200, {
          version: lib.version, asOf: lib.asOf, status: lib.status,
          policies: lib.policies.map(p => ({
            ...p,
            confirmed: confirmed.has(p.id),
            implemented: IMPLEMENTED_POLICY_IDS.has(p.id),
            effective: effective.has(p.id),
            hitCount: stats[p.id]?.hits ?? 0,
            lastHit: stats[p.id]?.lastHit ?? null,
            outcome: outcomes.policies[p.id] ?? null,
            issues: health.issues.filter(issue => issue.policyId === p.id),
          })),
          health: { effective: health.effective, confirmed: health.confirmed, issues: health.issues },
          invariants: lib.invariants, constitutional: lib.constitutional,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/autonomy') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { level?: unknown; note?: unknown; evidence?: any; actionGrants?: unknown };
        if (!(body.level === 0 || body.level === 1 || body.level === 2 || body.level === 3)) { json(res, 400, { error: 'level must be 0..3', code: 'autonomy-level-invalid' }); return; }
        const target = opts.framePath ?? defaultFramePath();
        const beforeText = readFileSync(target, 'utf8');
        const current = parseFrameContent(beforeText);
        const events = ledger.all();
        const requestedGrants = body.actionGrants !== undefined ? body.actionGrants : (body.level < 3 ? undefined : current.autonomy?.actionGrants);
        const legacyNote = body.evidence && typeof body.evidence === 'object' && !Array.isArray(body.evidence) && typeof body.evidence.note === 'string' ? body.evidence.note : undefined;
        const note = typeof body.note === 'string' ? body.note : legacyNote;
        // Evidence is derived from the ledger only; client-supplied samples/regretRate are ignored.
        const nowIso = new Date().toISOString();
        let nextAutonomy = normalizeAutonomy({ level: body.level, evidence: body.level === 0 ? undefined : { note }, grantedAt: nowIso, actionGrants: requestedGrants });
        if (!nextAutonomy) { json(res, 400, { error: 'autonomy evidence invalid', code: 'autonomy-evidence-invalid' }); return; }
        nextAutonomy = withDerivedAutonomyEvidence(nextAutonomy, events, new Date(nowIso));
        const problem = autonomyTransitionProblem(current.autonomy, nextAutonomy);
        if (problem) { json(res, 400, autonomyProblemBody(problem, effectiveAutonomyLevel(current))); return; }
        const updated = updateFrameContent(beforeText, { autonomy: nextAutonomy });
        const nextFrame = applyRuntimePolicyView(parseFrameContent(updated), opts.policiesPath);
        const nextLevel = effectiveAutonomyLevel(nextFrame);
        const change = autonomyChange(current.autonomy, nextAutonomy);
        commitFrameWithAudit(ledger, target, beforeText, updated, [
          { kind: 'frame_changed', at: nowIso, version: nextFrame.version, reason: 'autonomy update' },
          { kind: 'autonomy', at: nowIso, action: change.action, level: nextLevel, evidence: nextAutonomy.evidence, actionGrants: nextAutonomy.actionGrants, addedActionGrants: change.added, removedActionGrants: change.removed, by: 'user' },
        ]);
        const nowAfter = new Date();
        json(res, 200, { ok: true, ...describeAutonomy(nextFrame, ledger.all(), nowAfter, autonomyCalibrationView(deriveMemories(ledger.all(), nowAfter)), attentionReadinessForFrame(nextFrame)) });
        return;
      }

      // P3: one explicit confirmation on a live source approval mints a narrow, expiring allow_once grant.
      // Never defaults any tool open; the grant is exact capability + tool, 24h, logged, and revocable.
      if (req.method === 'POST' && url.pathname === '/api/autonomy/quick-grant') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { capability?: unknown; toolName?: unknown; requestId?: unknown };
        const capability = body.capability;
        if (!isQuickGrantCapability(capability)) { json(res, 400, { error: 'capability must be dsh.approval or claude.permission', code: 'quick-grant-capability-invalid' }); return; }
        const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : '';
        if (!toolName || toolName.length > 120 || /[\u0000-\u001f\u007f]/.test(toolName)) { json(res, 400, { error: 'toolName must be 1..120 printable characters', code: 'quick-grant-tool-invalid' }); return; }
        const requestId = typeof body.requestId === 'string' ? body.requestId : '';
        if (!requestId) { json(res, 400, { error: 'requestId required', code: 'quick-grant-request-required' }); return; }
        if (rejectIfArchived(ledger.all(), res, requestId)) return;
        const view = pendingViewMap(opts.dshApprovalBroker).get(requestId);
        if (!view || view.capability !== capability || !view.options.some(o => o.verb === 'allow_once')) { json(res, 409, { error: 'pending approval not found for this capability', code: 'quick-grant-not-pending' }); return; }
        const target = opts.framePath ?? defaultFramePath();
        const beforeText = readFileSync(target, 'utf8');
        const current = parseFrameContent(beforeText);
        const viewFrame = applyRuntimePolicyView(current, opts.policiesPath);
        const events = ledger.all();
        const latestAllocation = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(requestId));
        if (!latestAllocation || !isDeliverableAccept(latestAllocation.allocation)) {
          json(res, 409, { error: 'request is not awaiting a human decision', code: 'quick-grant-not-deliverable' }); return;
        }
        const requestEvent = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === requestId);
        if (!requestEvent || requestEvent.request.sourceRef?.toolName !== toolName) { json(res, 409, { error: 'pending approval does not match the requested tool', code: 'quick-grant-tool-mismatch' }); return; }
        if (effectiveAutonomyLevel(viewFrame) < 3) { json(res, 409, { error: 'autonomy level 3 required', code: 'autonomy-level-required' }); return; }
        if (!attentionReadyForFrame(viewFrame)) { json(res, 409, { error: 'Hozo is not ready: configure real Judge and Prepare and define a Frame first', code: 'quick-grant-not-ready' }); return; }
        const now = new Date();
        const nowIso = now.toISOString();
        const existing = current.autonomy?.actionGrants ?? [];
        const covers = (g: { toolNames?: string[] }) => g.toolNames === undefined || g.toolNames.some(t => t.trim() === toolName);
        const liveMatching = existing.filter(g => {
          if (g.capability !== capability || !covers(g)) return false;
          if (g.expiresAt === undefined) return true;
          const at = Date.parse(g.expiresAt);
          return !Number.isFinite(at) || at > now.getTime();
        });
        // Reuse the runtime gate so alreadyCovered means the existing grant can actually act now:
        // expired, malformed or policy-inert entries are ignored, exactly like the daemon path.
        const runtimeMatch = findBoundedActGrant(viewFrame, capability, toolName, now);
        if (runtimeMatch?.verb === 'allow_once') {
          json(res, 200, { ok: true, alreadyCovered: true, actionGrant: runtimeMatch.grant, expiresAt: runtimeMatch.grant.expiresAt, ...describeAutonomy(viewFrame, events, now, autonomyCalibrationView(deriveMemories(events, now)), attentionReadinessForFrame(viewFrame)) });
          return;
        }
        const conflict = runtimeMatch ?? liveMatching.find(g => g.verb !== 'allow_once');
        if (conflict) { json(res, 409, { error: 'a conflicting action grant already covers this tool; revoke it under Settings > Autonomy first', code: 'action-grant-conflict' }); return; }
        const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
        const grant = { capability, verb: 'allow_once', toolNames: [toolName], expiresAt, grantedAt: nowIso };
        const currentNote = current.autonomy?.evidence?.note;
        let nextAutonomy = normalizeAutonomy({ level: 3, ...(currentNote ? { evidence: { note: currentNote } } : {}), grantedAt: nowIso, actionGrants: [...existing, grant] });
        if (!nextAutonomy) { json(res, 400, { error: 'action grant invalid', code: 'quick-grant-invalid' }); return; }
        nextAutonomy = withDerivedAutonomyEvidence(nextAutonomy, events, now);
        const problem = autonomyTransitionProblem(current.autonomy, nextAutonomy);
        if (problem) { json(res, 400, autonomyProblemBody(problem, effectiveAutonomyLevel(current))); return; }
        const updated = updateFrameContent(beforeText, { autonomy: nextAutonomy });
        const nextFrame = applyRuntimePolicyView(parseFrameContent(updated), opts.policiesPath);
        const change = autonomyChange(current.autonomy, nextAutonomy);
        commitFrameWithAudit(ledger, target, beforeText, updated, [
          { kind: 'frame_changed', at: nowIso, version: nextFrame.version, reason: 'quick action grant' },
          { kind: 'autonomy', at: nowIso, action: change.action, level: effectiveAutonomyLevel(nextFrame), evidence: nextAutonomy.evidence, actionGrants: nextAutonomy.actionGrants, addedActionGrants: change.added, removedActionGrants: change.removed, by: 'user' },
        ]);
        const nowAfter = new Date();
        json(res, 200, { ok: true, actionGrant: grant, expiresAt, ...describeAutonomy(nextFrame, ledger.all(), nowAfter, autonomyCalibrationView(deriveMemories(ledger.all(), nowAfter)), attentionReadinessForFrame(nextFrame)) });
        return;
      }

      // P3: per-grant revoke removes only the exact grant the user confirmed. A stale view must not
      // replace the whole list (it could silently drop a grant added after render).
      if (req.method === 'POST' && url.pathname === '/api/autonomy/revoke-grant') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { grant?: unknown };
        const rawGrant = body.grant;
        if (!rawGrant || typeof rawGrant !== 'object' || Array.isArray(rawGrant)) { json(res, 400, { error: 'grant object required', code: 'revoke-grant-invalid' }); return; }
        const targetGrant = normalizeAutonomy({ level: 3, actionGrants: [rawGrant] })?.actionGrants?.[0];
        if (!targetGrant) { json(res, 400, { error: 'grant invalid', code: 'revoke-grant-invalid' }); return; }
        const target = opts.framePath ?? defaultFramePath();
        const beforeText = readFileSync(target, 'utf8');
        const current = parseFrameContent(beforeText);
        const events = ledger.all();
        const grants = current.autonomy?.actionGrants ?? [];
        const sameGrant = (a: any, b: any): boolean => a.capability === b.capability && a.verb === b.verb && (a.policyId ?? null) === (b.policyId ?? null) && (a.expiresAt ?? null) === (b.expiresAt ?? null) && (a.grantedAt ?? null) === (b.grantedAt ?? null) && (a.toolNames === undefined ? 'undefined' : JSON.stringify(a.toolNames)) === (b.toolNames === undefined ? 'undefined' : JSON.stringify(b.toolNames));
        const index = grants.findIndex(g => sameGrant(g, targetGrant));
        if (index < 0) {
          const frameNow = applyRuntimePolicyView(current, opts.policiesPath);
          const nowMiss = new Date();
          json(res, 200, { ok: true, alreadyRemoved: true, ...describeAutonomy(frameNow, events, nowMiss, autonomyCalibrationView(deriveMemories(events, nowMiss)), attentionReadinessForFrame(frameNow)) });
          return;
        }
        const now = new Date();
        const nowIso = now.toISOString();
        const remaining = grants.filter((_, i) => i !== index);
        const level = current.autonomy?.level ?? 3;
        const note = current.autonomy?.evidence?.note;
        let nextAutonomy = normalizeAutonomy({ level, ...(note ? { evidence: { note } } : {}), grantedAt: nowIso, actionGrants: remaining });
        if (!nextAutonomy) { json(res, 400, { error: 'autonomy state invalid', code: 'revoke-grant-invalid' }); return; }
        nextAutonomy = withDerivedAutonomyEvidence(nextAutonomy, events, now);
        const problem = autonomyTransitionProblem(current.autonomy, nextAutonomy);
        if (problem) { json(res, 400, autonomyProblemBody(problem, effectiveAutonomyLevel(current))); return; }
        const updated = updateFrameContent(beforeText, { autonomy: nextAutonomy });
        const nextFrame = applyRuntimePolicyView(parseFrameContent(updated), opts.policiesPath);
        const change = autonomyChange(current.autonomy, nextAutonomy);
        commitFrameWithAudit(ledger, target, beforeText, updated, [
          { kind: 'frame_changed', at: nowIso, version: nextFrame.version, reason: 'revoke action grant' },
          { kind: 'autonomy', at: nowIso, action: change.action, level: effectiveAutonomyLevel(nextFrame), evidence: nextAutonomy.evidence, actionGrants: nextAutonomy.actionGrants, addedActionGrants: change.added, removedActionGrants: change.removed, by: 'user' },
        ]);
        const nowAfter = new Date();
        json(res, 200, { ok: true, ...describeAutonomy(nextFrame, ledger.all(), nowAfter, autonomyCalibrationView(deriveMemories(ledger.all(), nowAfter)), attentionReadinessForFrame(nextFrame)) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/selfuse/start') {
        if (!requireAuth(req, res)) return;
        const state = startSelfUse(opts.selfUsePath ?? selfUsePath());
        json(res, 200, { ok: true, startedAt: state.startedAt });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/integrations/dsh') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { action?: string; confirm?: boolean };
        if (body.confirm !== true) throw new Error('confirmation required');
        if (body.action === 'install') installDshPlugin({ confirm: true });
        else if (body.action === 'uninstall') uninstallDshPlugin({ confirm: true });
        else throw new Error('action must be install or uninstall');
        let profiles: string[] = [];
        try { profiles = readdirSync(join(dshHome(), 'profiles'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch {}
        const target = dshPluginTarget();
        const registered = dshRegisteredProfiles();
        const command = 'dsh plugin --profile ' + (profiles[0] ?? '<profile>') + ' add ' + target;
        json(res, 200, { ok: true, installed: body.action === 'install', registered: registered.length > 0, registeredProfiles: registered, target, profiles, command });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/held/release') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { requestIds?: string[] };
        const frame = loadUiFrame();
        if (!attentionReadyForFrame(frame)) { json(res, 400, { ok: false, error: 'Hozo not ready: configure Judge and Prepare and define a Frame first' }); return; }
        const ids = Array.isArray(body.requestIds) ? body.requestIds.map(String).filter(Boolean) : undefined;
        const result = releaseHeldRequests({ ledger, frame, ...(ids && ids.length ? { requestIds: ids } : {}) });
        json(res, 200, { ...result });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/held/archive') {
        if (!requireAuth(req, res)) return;
        let rawBody: any;
        try { rawBody = JSON.parse(await readBody(req)); } catch { json(res, 400, { ok: false, error: 'invalid JSON body', code: 'invalid_body' }); return; }
        const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {};
        const wanted = Array.isArray(body.requestIds) ? body.requestIds.map(String).filter(Boolean) : [];
        const ids = wanted.length ? wanted : undefined;
        if (body.confirm !== true) {
          const plan = planHeldArchive({ ledger, ...(ids ? { requestIds: ids } : {}), broker: opts.dshApprovalBroker });
          if (plan.blockers.length) {
            json(res, 409, { ok: false, error: 'archive_blocked', code: 'archive_blocked', blockers: plan.blockers, groups: plan.groups, totalCount: plan.totalCount, skipped: plan.skipped, selectionHash: plan.selectionHash });
            return;
          }
          json(res, 200, { ok: true, preview: true, groups: plan.groups, totalCount: plan.totalCount, skipped: plan.skipped, selectionHash: plan.selectionHash, blockers: [] });
          return;
        }
        if (typeof body.selectionHash !== 'string' || !body.selectionHash) { json(res, 409, { ok: false, error: 'selection changed; preview again', code: 'archive_selection_changed' }); return; }
        const result = confirmHeldArchive({ ledger, ...(ids ? { requestIds: ids } : {}), selectionHash: body.selectionHash, broker: opts.dshApprovalBroker });
        if (!result.ok) {
          json(res, result.status, { ok: false, error: result.code, code: result.code, ...(result.code === 'archive_blocked' ? { blockers: result.blockers } : {}) });
          return;
        }
        json(res, 200, { ...result });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/frame/update') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as { goal?: string; doneWhen?: string; never?: string[]; outOfScope?: string[]; windows?: any[]; budget?: Record<string, number>; priorityRules?: any[]; quiet?: any[]; allocation?: Record<string, unknown>; autonomy?: any; confirm?: boolean; version?: number };
        if (body.confirm !== true) throw new Error('confirmation required');
        const goal = typeof body.goal === 'string' ? body.goal.trim() : undefined;
        const doneWhen = typeof body.doneWhen === 'string' ? body.doneWhen.trim() : undefined;
        const never = Array.isArray(body.never) ? body.never.map(v => String(v).trim()).filter(Boolean) : undefined;
        const outOfScope = Array.isArray(body.outOfScope) ? body.outOfScope.map(v => String(v).trim()).filter(Boolean) : undefined;
        const windows = Array.isArray(body.windows) ? body.windows : undefined;
        const budget = body.budget && typeof body.budget === 'object' && !Array.isArray(body.budget) ? body.budget : undefined;
        const priorityRules = Array.isArray(body.priorityRules) ? body.priorityRules : undefined;
        const quiet = Array.isArray(body.quiet) ? body.quiet : undefined;
        const allocation = body.allocation && typeof body.allocation === 'object' && !Array.isArray(body.allocation) ? body.allocation as any : undefined;
        let autonomy = body.autonomy === undefined || body.autonomy === null ? undefined : normalizeAutonomy(body.autonomy);
        if (body.autonomy !== undefined && body.autonomy !== null && !autonomy) throw new Error('autonomy must be {level:0|1|2|3, evidence?:{samples,regretRate,note}}');
        if (autonomy) autonomy = withDerivedAutonomyEvidence(autonomy, ledger.all(), new Date());
        if (goal === '' || doneWhen === '') throw new Error('goal and doneWhen cannot be empty');
        if (goal === undefined && doneWhen === undefined && never === undefined && outOfScope === undefined && windows === undefined && budget === undefined && priorityRules === undefined && quiet === undefined && allocation === undefined && autonomy === undefined) throw new Error('no frame fields to update');
        const target = opts.framePath ?? defaultFramePath();
        const current = readFileSync(target, 'utf8');
        const currentFrame = parseFrameContent(current);
        if (body.version !== currentFrame.version) { json(res, 409, { error: 'frame version mismatch; reload before editing' }); return; }
        const prevAutonomy = effectiveAutonomyLevel(currentFrame);
        if (autonomy) {
          const problem = autonomyTransitionProblem(currentFrame.autonomy, autonomy);
          if (problem) { json(res, 400, autonomyProblemBody(problem, prevAutonomy)); return; }
        }
        const updated = updateFrameContent(current, { goal, doneWhen, never, outOfScope, windows, budget, priorityRules, quiet, allocation, autonomy });
        const nextFrame = parseFrameContent(updated);
        const nowIso = new Date().toISOString();
        const updateEvents: LedgerEvent[] = [{ kind: 'frame_changed', at: nowIso, version: nextFrame.version, reason: 'ui frame update' }];
        if (autonomy !== undefined) {
          const change = autonomyChange(currentFrame.autonomy, nextFrame.autonomy);
          updateEvents.push({ kind: 'autonomy', at: nowIso, action: change.action, level: effectiveAutonomyLevel(nextFrame), evidence: nextFrame.autonomy?.evidence, actionGrants: nextFrame.autonomy?.actionGrants, addedActionGrants: change.added, removedActionGrants: change.removed, by: 'user' });
        }
        commitFrameWithAudit(ledger, target, current, updated, updateEvents);
        json(res, 200, { ok: true, version: nextFrame.version });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/sources/add') {
        if (!requireAuth(req, res)) return;
        const body = JSON.parse(await readBody(req)) as {
          id?: string; path?: string; adapter?: string; key?: string;
          summary?: string; status?: string; kind?: string; backfill?: boolean; replyPath?: string;
        };
        if (!body.id || !body.path || !body.key) throw new Error('id, path and key are required');
        addSource({
          id: body.id,
          path: body.path,
          adapter: body.adapter === 'jsonl' ? 'jsonl' : 'json_array',
          key: body.key,
          fields: { summary: body.summary, status: body.status, kind: body.kind },
          backfill: body.backfill === true,
          ...(typeof body.replyPath === 'string' && body.replyPath.trim() ? { reply: { path: body.replyPath.trim() } } : {}),
        }, opts.sourcesPath);
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/trace') {
        if (!requireAuth(req, res)) return;
        const id = url.searchParams.get('id');
        if (!id) throw new Error('id required');
        const lines = traceRequest(ledger.all(), id);
        json(res, 200, { id, lines, text: renderTrace(id, lines) });
        return;
      }

      json(res, 404, { error: 'not found' });
    } catch (error) {
      json(res, 400, { error: (error as Error).message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    port,
    url: 'http://127.0.0.1:' + port + '/',
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}
