import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { startHookServer, type HookApprovalResult, type HookQuestionResult, type HookServerHandle } from './hook-server.js';
import { startUiServer, type UiServerHandle } from './ui.js';
import { drainSpool } from './spool.js';
import { claudeQuestionAnswers, normalizeClaudeHook } from '../adapters/integrations/claude.js';
import { normalizeDshApproval, normalizeDshEvent, normalizeDshQuestion } from '../adapters/integrations/dsh.js';
import { CodexApprovalBridge } from '../adapters/integrations/codex-approval.js';
import { CodexQuestionBridge } from '../adapters/integrations/codex-question.js';
import { CodexAppServerAttacher, type CodexAppServerAttacherOptions } from '../adapters/integrations/codex-app-server-attach.js';
import { DshApprovalBroker, type PendingQuestionItem } from '../adapters/approval-bridge.js';
import { frameReference, loadFrame } from '../application/frame.js';
import { Ledger } from '../infrastructure/ledger.js';
import { ingestRequest, type IngestResult } from '../application/ingest.js';
import { prepareRequest, prepareWithModel } from '../application/prepare.js';
import { autonomyAllows, autonomyAudit } from '../core/autonomy.js';
import { findBoundedActGrant } from '../core/bounded-act.js';
import { resolutionIdempotencyKey } from '../core/source-action-contract.js';
import { isAuthorizedNoAttentionOutcome, isDeliverableAccept } from '../core/allocation-semantics.js';
import { m10AllowsAutoSourceAction, renderM10SourceReturn, resolveM10SourceReturn } from '../core/decision-sufficiency.js';
import { recoverAutonomyTransaction } from '../application/autonomy-recovery.js';
import { repairLegacyOutcomeAllocations } from '../application/outcome-repair.js';
import { allocationCalibrationEvents, semanticLedgerFingerprint } from '../application/autonomy-decision.js';
import { reviewMemoryIfDue } from '../application/memory-review.js';
import { judgeRequest } from '../application/judge.js';
import { CLAUDE_QUESTION_ANSWER_TTL_MS, settleSubmittedResolutionFromAck, sweepSubmittedResolutions } from '../application/resolution-receipts.js';
import { reconcileOrphanSourceDecisions } from '../application/orphan-source-decisions.js';
import { reallocateWithJudge } from '../application/reallocate.js';
import { pullSource } from '../application/pull.js';
import { ensureFrame } from '../application/bootstrap.js';
import { maintainPolicies } from '../application/policy-maintenance.js';
import { policyHitStats } from '../application/policy.js';
import { scanFrictionFeed, writeFrictionFeed } from '../application/friction-feed.js';
import { syncFrictionCardOutbox } from '../application/friction-cards.js';
import { readinessWatchFailure, readinessWatchNotice, readinessWatchSnapshot, type ReadinessWatchState } from '../application/readiness-watch.js';
import { ensureUserEnvTemplate } from '../../config/loader.js';
import { dueSentinels } from '../application/sentinels.js';
import { attachDistinction } from '../core/distinction.js';
import { isSourceEnabled, loadSources } from '../infrastructure/sources.js';
import { attentionModelId, createAttentionModel } from '../../model.js';
import { attentionModelReadiness, attentionReadyForFrame } from '../application/model-readiness.js';
import { advanceHeldRequests } from '../application/held-runtime.js';
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot, LedgerEvent, ResolutionAuthorization, ResolutionChoice, ResolutionRecord } from '../core/types.js';
import { carryMergedAllocation, hasMergedMetadata } from '../application/merge.js';
import { terminalStates } from '../core/terminal-state.js';
import { applyDshReplyAck, applyDshReplyTurnEnd, nextDshReplyJobs, sweepDshReplyTimeouts } from '../adapters/replies/dsh-reply.js';
import { reconcileClaudeRepliesOnRestart, sweepClaudeReplyTimeouts } from '../adapters/replies/claude-reply.js';
import { createClaudeReplyRunner, type ClaudeReplyRunner } from '../adapters/replies/claude-reply-runner.js';
import { createCodexReplyRunner, type CodexReplyRunner } from '../adapters/replies/codex-reply-runner.js';
import { reconcileCodexRepliesOnRestart } from '../adapters/replies/codex-reply.js';
import {
  daemonConfigPath,
  framePath as defaultFramePath,
  frictionFeedPath as defaultFrictionFeedPath,
  frictionOutboxDir as defaultFrictionOutboxDir,
  heartbeatPath as defaultHeartbeatPath,
  hookRetryPath,
  sourcesStatePath,
  sourcesStatusPath,
} from '../infrastructure/home.js';

interface SourceStatus {
  at: string;
  count?: number;
  warnings?: number;
  error?: string | null;
}

function readSourceStatus(): Record<string, SourceStatus> {
  try {
    const raw = JSON.parse(readFileSync(sourcesStatusPath(), 'utf8')) as Record<string, SourceStatus>;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function saveSourceStatus(status: Record<string, SourceStatus>): void {
  try {
    mkdirSync(dirname(sourcesStatusPath()), { recursive: true });
    writeFileSync(sourcesStatusPath(), JSON.stringify(status, null, 2), 'utf8');
  } catch {}
}

function resolutionChoice(questions: PendingQuestionItem[], answers: Array<{ id: string; selected: string[]; custom?: string }>): ResolutionChoice {
  let customCount = 0;
  let choiceDiffered = false;
  for (const answer of answers) {
    const custom = typeof answer.custom === 'string' ? answer.custom.trim() : '';
    if (custom) customCount += 1;
    if (custom) { choiceDiffered = true; continue; }
    const question = questions.find(q => q.id === answer.id);
    const first = question?.options?.[0]?.label;
    const selected = Array.isArray(answer.selected) ? answer.selected : [];
    if (first === undefined) continue; // free-form only: custom above is the only signal
    if (selected.length !== 1 || selected[0] !== first) choiceDiffered = true;
  }
  return { questionCount: questions.length, customCount, choiceDiffered };
}

/** DSH protocol timeout = transport lease only; never an attention deadline. */
function dshResponseDeadlineMs(request: AttentionRequest): number {
  const fromRef = request.sourceRef?.responseDeadline;
  if (typeof fromRef === 'string') {
    const ms = Date.parse(fromRef);
    if (Number.isFinite(ms)) return ms;
  }
  // Backward compatibility for pre-split ledger snapshots where deadline carried the lease timeout.
  return request.deadline ? Date.parse(request.deadline) : NaN;
}

export interface DaemonConfig {
  intervalSeconds: number;
  excludeCwd: string[];
  excludeSessionIds: string[];
  prepareLlm: boolean;
  judgeLlm: boolean;
}

export function loadDaemonConfig(path = daemonConfigPath()): DaemonConfig {
  if (!existsSync(path)) return { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: true, judgeLlm: true };
  const data = parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  return {
    intervalSeconds: typeof data?.intervalSeconds === 'number' ? data.intervalSeconds : 30,
    excludeCwd: strings(data?.excludeCwd),
    excludeSessionIds: strings(data?.excludeSessionIds),
    prepareLlm: data?.prepareLlm !== false,
    judgeLlm: data?.judgeLlm !== false,
  };
}

function norm(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function isExcluded(payload: Record<string, unknown>, config: DaemonConfig): boolean {
  const sessionId = String(payload.session_id ?? '');
  if (sessionId && config.excludeSessionIds.includes(sessionId)) return true;
  const cwd = norm(String(payload.cwd ?? payload.session_cwd ?? ''));
  if (!cwd) return false;
  return config.excludeCwd.some(item => {
    const prefix = norm(item);
    return prefix.length > 0 && (cwd === prefix || cwd.startsWith(prefix + '/'));
  });
}

class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }
}

/** Latest request_received snapshot for a request id (last one wins, same as the read models). */
function latestRequestSnapshot(events: LedgerEvent[], requestId: string): AttentionRequest | undefined {
  let out: AttentionRequest | undefined;
  for (const e of events) if (e.kind === 'request_received' && e.request.id === requestId) out = e.request;
  return out;
}

function latestAllocationFor(events: LedgerEvent[], requestId: string): Allocation | undefined {
  let out: Allocation | undefined;
  for (const e of events) if (e.kind === 'allocation' && e.allocation.requestIds.includes(requestId)) out = e.allocation;
  return out;
}

/** Allocation fields that represent the decision itself (ids/revision/reason/cutRef are bookkeeping). */
function allocationDecisionShape(allocation: Allocation): string {
  const { revision: _revision, decidedAt: _decidedAt, cutRef: _cutRef, reason: _reason, requestIds: _requestIds, mergedFrom: _mergedFrom, ...decision } = allocation;
  return JSON.stringify(decision);
}

function sameIdSet(a: string[], b: string[]): boolean { return JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort()); }
function sameEvidence(a?: string[], b?: string[]): boolean { return JSON.stringify(a ?? []) === JSON.stringify(b ?? []); }

/** Deliverable accepts are judgeable; authorized low-risk no-attention outcomes remain judgeable, not self_heal. */
function isJudgeCandidateOutcome(allocation: Allocation): boolean {
  return isAuthorizedNoAttentionOutcome(allocation) && !isDeliverableAccept(allocation);
}
function isJudgeCandidate(allocation: Allocation): boolean {
  return isDeliverableAccept(allocation) || isJudgeCandidateOutcome(allocation);
}

type UpgradeBase =
  | { kind: 'same' }
  | { kind: 'merged'; request: AttentionRequest; allocation: Allocation; nextRevision: number }
  | { kind: 'diverged' };

/**
 * Classify what happened to the captured allocation while an async judge/prepare upgrade was awaiting.
 * - same: still the captured allocation -> ordinary upgrade.
 * - merged: only a merge extended the SAME decision (requestIds/mergedFrom grew; revision/reason
 *   bookkeeping changed) -> rebase onto the latest request snapshot + next revision and carry the
 *   merged ids forward. Never write the captured revision/short request id list over the merge.
 * - diverged: the decision itself changed (user pull/defer/ignore, repair, another judge) -> the stale
 *   upgrade must skip instead of overwriting newer state.
 */
function classifyUpgradeBase(events: LedgerEvent[], capturedRequest: AttentionRequest, capturedAllocation: Allocation): UpgradeBase {
  const currentAllocation = latestAllocationFor(events, capturedRequest.id);
  if (!currentAllocation) return { kind: 'diverged' };
  const terminal = terminalStates(events).get(capturedRequest.id);
  if (terminal !== undefined && terminal !== 'open') return { kind: 'diverged' };
  const currentRequest = latestRequestSnapshot(events, capturedRequest.id) ?? capturedRequest;
  const sameRevision = (currentAllocation.revision ?? 1) === (capturedAllocation.revision ?? 1);
  const sameDecision = allocationDecisionShape(currentAllocation) === allocationDecisionShape(capturedAllocation);
  const sameIds = sameIdSet(currentAllocation.requestIds, capturedAllocation.requestIds) && sameIdSet(currentAllocation.mergedFrom ?? [], capturedAllocation.mergedFrom ?? []);
  const sameRequest = currentRequest.summary === capturedRequest.summary && sameEvidence(currentRequest.evidenceRefs, capturedRequest.evidenceRefs);
  if (sameRevision && sameDecision && sameIds && sameRequest) return { kind: 'same' };
  const currentIds = new Set(currentAllocation.requestIds);
  const capturedIds = new Set(capturedAllocation.requestIds);
  const superset = currentAllocation.requestIds[0] === capturedAllocation.requestIds[0]
    && [...capturedIds].every(id => currentIds.has(id));
  const currentMerged = new Set(currentAllocation.mergedFrom ?? []);
  const mergedSuperset = [...new Set(capturedAllocation.mergedFrom ?? [])].every(id => currentMerged.has(id));
  if (sameDecision && superset && mergedSuperset) {
    return { kind: 'merged', request: currentRequest, allocation: currentAllocation, nextRevision: (currentAllocation.revision ?? 1) + 1 };
  }
  return { kind: 'diverged' };
}

export interface AttentionDaemonOptions {
  token: string;
  port: number;
  framePath?: string;
  policiesPath?: string;
  /** A_attn lifecycle maintenance (retire dead declarations, review due policies, reconcile stale confirmations). */
  maintainPolicies?: boolean;
  /** Periodically persist the read-only Attention/Friction Feed, materialize Friction Card candidates, and run the read-only readiness watch (derived state/log only). */
  scanFriction?: boolean;
  frictionFeedPath?: string;
  frictionOutboxDir?: string;
  /** Test seam: override the readiness evaluation used by the watch; defaults to attentionModelReadiness(). */
  readinessSnapshot?: () => ReadinessWatchState;
  /** Test seam: override the daemon tick interval; defaults to config.intervalSeconds (minimum 5s). */
  tickIntervalMs?: number;
  /** Test seam: awaited once at the start of each tick (before source/attachment sync); does not run after close. */
  tickGate?: () => void | Promise<void>;
  /** Test seam: override the clock used for resolution/Claude-question sweeps and due-sentinel checks; defaults to Date.now. */
  nowMs?: () => number;
  /** Test seam: override the in-memory Claude question answer evidence TTL; defaults to 5 minutes. */
  claudeQuestionAnswerTtlMs?: number;
  ledgerPath: string;
  cursorPath?: string;
  config: DaemonConfig;
  prepareModel?: any;
  prepareModelId?: string;
  judgeModel?: any;
  judgeModelId?: string;
  judgeFn?: (request: AttentionRequest, frame: Frame) => Promise<JudgeSnapshot>;
  sourcesPath?: string;
  spoolPath?: string;
  uiPort?: number;
  heartbeatPath?: string;
  /** R16: override the Claude CLI reply runner (tests inject a mocked spawn/live-check). */
  claudeReplyRunner?: ClaudeReplyRunner;
  /** G1: override the Codex app-server reply runner (tests may inject a stub). */
  codexReplyRunner?: CodexReplyRunner;
  /** Attach-only Codex shared app-server seams (env/socket/client factory/timings) and outcome TTL. */
  codexAppServer?: Omit<Partial<CodexAppServerAttacherOptions>, 'onEvent' | 'onClose' | 'onStatus'> & { outcomeTtlMs?: number };
}

export interface AttentionDaemonHandle {
  handle: HookServerHandle;
  ui?: UiServerHandle;
  close: () => Promise<void>;
}

export async function startAttentionDaemon(opts: AttentionDaemonOptions): Promise<AttentionDaemonHandle> {
  ensureUserEnvTemplate();
  const clockNow = (): number => (opts.nowMs ? opts.nowMs() : Date.now());
  const claudeQuestionAnswerTtlMs = opts.claudeQuestionAnswerTtlMs ?? CLAUDE_QUESTION_ANSWER_TTL_MS;
  ensureFrame(opts.framePath ?? defaultFramePath());
  const loadDaemonFrame = (path = opts.framePath ?? defaultFramePath()): Frame => loadFrame(path, { policiesPath: opts.policiesPath });
  let lastPolicyMaintenanceAt = 0;
  let lastPolicyMaintenanceWarning = '';
  const runPolicyMaintenance = (): void => {
    if (opts.maintainPolicies !== true) return;
    lastPolicyMaintenanceAt = Date.now();
    try {
      const result = maintainPolicies({
        ...(opts.policiesPath ? { libraryPath: opts.policiesPath } : {}),
        framePath: opts.framePath ?? defaultFramePath(),
        ledgerPath: opts.ledgerPath,
        stats: () => policyHitStats(new Ledger(opts.ledgerPath).all()),
      });
      if (result.changed) {
        console.log('[attentiond] policy maintenance: ' + result.actions.map(action => action.kind + ' ' + action.policyId).join(', '));
      }
      const warning = result.warnings.join(' | ');
      if (warning && warning !== lastPolicyMaintenanceWarning) console.error('[attentiond] policy maintenance warning: ' + warning);
      lastPolicyMaintenanceWarning = warning;
    } catch (error) {
      console.error('[attentiond] policy maintenance failed: ' + (error as Error).message);
    }
  };
  try { recoverAutonomyTransaction(opts.framePath ?? defaultFramePath(), opts.ledgerPath); } catch {}
  runPolicyMaintenance();
  const frictionFeedFile = opts.frictionFeedPath ?? defaultFrictionFeedPath();
  const frictionOutbox = opts.frictionOutboxDir ?? defaultFrictionOutboxDir();
  let lastFrictionScanAt = 0;
  const runFrictionScan = (): void => {
    if (opts.scanFriction !== true) return;
    lastFrictionScanAt = Date.now();
    try {
      const feed = scanFrictionFeed(new Ledger(opts.ledgerPath).all(), { now: new Date() });
      writeFrictionFeed(feed, frictionFeedFile);
      if (feed.candidates.length > 0) console.log('[attentiond] friction feed: ' + feed.candidates.length + ' candidate(s) → ' + frictionFeedFile);
      try {
        const cards = syncFrictionCardOutbox(feed, frictionOutbox);
        if (cards.written.length > 0) console.log('[attentiond] friction cards: ' + cards.written.length + ' written → ' + cards.dir);
      } catch (error) {
        console.error('[attentiond] friction outbox sync failed: ' + (error as Error).message);
      }
    } catch (error) {
      console.error('[attentiond] friction scan failed: ' + (error as Error).message);
    }
  };
  let lastReadiness: { fingerprint: string; ready: boolean } | undefined;
  const runReadinessWatch = (): void => {
    if (opts.scanFriction !== true) return;
    let current;
    try { current = opts.readinessSnapshot ? opts.readinessSnapshot() : readinessWatchSnapshot(attentionModelReadiness()); } catch (error) { current = readinessWatchFailure(error); }
    const notice = readinessWatchNotice(lastReadiness, current);
    lastReadiness = { fingerprint: current.fingerprint, ready: current.ready };
    if (notice) console.error(notice);
  };
  // R16: never auto-retry a Claude reply from a previous daemon process; it may already have reached Claude.
  try { reconcileClaudeRepliesOnRestart(new Ledger(opts.ledgerPath), new Date()); } catch (error) { console.error('[attentiond] claude reply restart sweep failed: ' + (error as Error).message); }
  // G1 common contract: DSH approval/question and Claude permission/question gates live only in memory.
  // Requests left by a previous process have no live lease: record them as returned to the native source
  // flow, and mark submitted decisions this process can never confirm as terminal-unconfirmed (never success).
  try { reconcileOrphanSourceDecisions(new Ledger(opts.ledgerPath), clockNow()); } catch (error) { console.error('[attentiond] orphan source decision restart reconciliation failed: ' + (error as Error).message); }
  const claudeReplyRunner = opts.claudeReplyRunner ?? createClaudeReplyRunner({ ledgerPath: opts.ledgerPath });
  // Idempotent repair only when A_attn is actually available (Judge+Prepare ready); never act without A_attn.
  if (attentionModelReadiness().ready) {
    try {
      const startupFrame = loadDaemonFrame();
      if (attentionReadyForFrame(startupFrame)) repairLegacyOutcomeAllocations(new Ledger(opts.ledgerPath), startupFrame, { apply: true });
    } catch {}
  }
  // Scan after startup reconciliations/repairs so the derived feed does not capture pre-repair states.
  runFrictionScan();
  runReadinessWatch();
  const queue = new SerialQueue();
  const cursorPath = opts.cursorPath ?? sourcesStatePath();
  const heartbeatPath = opts.heartbeatPath ?? defaultHeartbeatPath();
  let heartbeat: Record<string, unknown> = {};
  const writeHeartbeat = (patch: Record<string, unknown> = {}): void => {
    heartbeat = { ...heartbeat, ...patch };
    mkdirSync(dirname(heartbeatPath), { recursive: true });
    writeFileSync(heartbeatPath, JSON.stringify(heartbeat, null, 2), 'utf8');
  };
  writeHeartbeat({
    running: true,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    hookPort: opts.port,
    uiPort: opts.uiPort,
  });
  const spoolPath = opts.spoolPath ?? hookRetryPath();
  const pendingJudgePath = join(dirname(spoolPath), 'pending-judge.jsonl');

  const loadCursor = (): Record<string, any> => {
    try {
      return JSON.parse(readFileSync(cursorPath, 'utf8')) as Record<string, any>;
    } catch {
      return {};
    }
  };
  const saveCursor = (cursor: Record<string, any>): void => {
    mkdirSync(dirname(cursorPath), { recursive: true });
    writeFileSync(cursorPath, JSON.stringify(cursor, null, 2), 'utf8');
  };

  const ingest = (request: AttentionRequest, ingestOpts: { holdWhenUnready?: boolean } = {}): Promise<IngestResult> =>
    queue.enqueue(async () => {
      const frame = loadDaemonFrame();
      const ledger = new Ledger(opts.ledgerPath);
      return ingestRequest(request, frame, ledger, { ...ingestOpts, frameNow: () => loadDaemonFrame() });
    });

  /** Post-claim Prepare uses the latest judged allocation, not the no-longer-current provisional base. */
  function latestIngestedForPrepare(result: Extract<IngestResult, { kind: 'ingested' }>): Extract<IngestResult, { kind: 'ingested' }> {
    try {
      const latest = [...new Ledger(opts.ledgerPath).all()].reverse().find(e => e.kind === 'allocation' && e.allocation.requestIds.includes(result.request.id));
      if (latest?.kind === 'allocation') return { ...result, allocation: latest.allocation };
    } catch {}
    return result;
  }

  async function upgradePrepared(result: IngestResult): Promise<void> {
    if (result.kind !== 'ingested') return;
    if (!opts.config.prepareLlm) return;
    if (!attentionModelReadiness().ready) return;
    if (!isDeliverableAccept(result.allocation)) return;
    let frame: Frame;
    try { frame = loadDaemonFrame(); } catch { return; }
    const frameKey = JSON.stringify(frame);
    if (!attentionReadyForFrame(frame)) return;
    if (!autonomyAllows(frame, 'prepare_context')) return;
    const prepareModel = opts.prepareModel ?? createAttentionModel('prepare');
    if (!prepareModel) return;
    const prepareModelId = opts.prepareModel ? opts.prepareModelId : attentionModelId('prepare');
    try {
      // A burst merge (or another state change) may land while the model is generating. Re-read the
      // ledger before generating and again inside the queue; rebase once onto the latest merged
      // snapshot, and never append a prepared draft for a summary/allocation that is no longer current.
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!attentionReadyForFrame(frame)) return;
        const base = classifyUpgradeBase(new Ledger(opts.ledgerPath).all(), result.request, result.allocation);
        if (base.kind === 'diverged') return;
        const targetRequest = base.kind === 'merged' ? base.request : result.request;
        const targetAllocation = base.kind === 'merged' ? base.allocation : result.allocation;
        if (!isDeliverableAccept(targetAllocation)) return;
        const targetRevision = base.kind === 'merged' ? base.nextRevision : (result.allocation.revision ?? 1) + 1;
        let prepareExposure: { memoryIds: string[]; at: string } | undefined;
        const prepared = await prepareWithModel(targetRequest, targetAllocation, frame, prepareModel, prepareModelId, new Ledger(opts.ledgerPath), {
          deferExposure: (memoryIds, at) => { if (memoryIds.length) prepareExposure = { memoryIds, at }; },
        });
        const outcome = await queue.enqueue(async () => {
          // Re-check after the model await: a revoke or a merge during the wait must stop a stale write.
          const latestFrame = loadDaemonFrame();
          // A changed Frame context invalidates the model draft; never reuse it under a new contract.
          if (JSON.stringify(latestFrame) !== frameKey) return 'done' as const;
          if (!attentionReadyForFrame(latestFrame)) return 'done' as const;
          if (!autonomyAllows(latestFrame, 'prepare_context')) return 'done' as const;
          const ledger = new Ledger(opts.ledgerPath);
          const latest = classifyUpgradeBase(ledger.all(), result.request, result.allocation);
          if (latest.kind === 'diverged') return 'done' as const;
          const latestRequest = latest.kind === 'merged' ? latest.request : result.request;
          const latestRevision = latest.kind === 'merged' ? latest.nextRevision : (result.allocation.revision ?? 1) + 1;
          if (latestRevision !== targetRevision || latestRequest.summary !== targetRequest.summary || !sameEvidence(latestRequest.evidenceRefs, targetRequest.evidenceRefs)) return 'retry' as const;
          prepared.autonomy = autonomyAudit(latestFrame, 'prepare_context');
          const batch: LedgerEvent[] = [];
          if (prepareExposure) batch.push({ kind: 'memory_exposure', at: prepareExposure.at, requestId: result.request.id, stage: 'prepare', memoryIds: prepareExposure.memoryIds });
          batch.push({ kind: 'prepared', at: prepared.createdAt, requestId: result.request.id, prepared, frameRef: frameReference(latestFrame) });
          ledger.appendAll(batch);
          return 'done' as const;
        });
        if (outcome === 'done') return;
      }
    } catch (error) {
      console.error('[attentiond] prepare llm failed: ' + (error as Error).message);
    }
  }

  async function upgradeJudged(result: IngestResult, preset?: JudgeSnapshot, upgradeOpts: { skipPrepareModel?: boolean; judgeExposure?: { memoryIds: string[]; at: string }; judgeFrameRef?: ReturnType<typeof frameReference> } = {}): Promise<boolean> {
    if (result.kind !== 'ingested') return false;
    let guardFrame: Frame;
    try { guardFrame = loadDaemonFrame(); } catch { return false; }
    if (!attentionReadyForFrame(guardFrame)) return false;
    // A deliverable accept can be upgraded by the LLM judge. An authorized low-risk no-attention
    // outcome (including the legacy absorb token) must also get the judge: the rule class is a weak prior.
    // outOfScope self_heal, never boundaries and other no-attention decisions are not judge candidates.
    const a = result.allocation;
    if (!isJudgeCandidate(a)) return false;
    if (!opts.config.judgeLlm) return false;
    const judgeModel = opts.judgeFn ? undefined : (opts.judgeModel ?? createAttentionModel('judge'));
    if (!opts.judgeFn && !judgeModel) return false;
    const judgeModelId = opts.judgeModel ? opts.judgeModelId : attentionModelId('judge');
    try {
      let frame = loadDaemonFrame();
      // Keep the Frame identity that produced the verdict itself; a later Frame may reallocate the
      // same snapshot, but the Judge event must not be relabelled as if it had seen the new Frame.
      const judgeFrameRef = preset ? upgradeOpts.judgeFrameRef : frameReference(frame);
      if (!judgeFrameRef) return false;
      let judgeExposure = upgradeOpts.judgeExposure;
      const rawJudged = preset ?? (opts.judgeFn
        ? await opts.judgeFn(result.request, frame)
        : await judgeRequest(judgeModel, result.request, frame, judgeModelId, new Ledger(opts.ledgerPath), {
          deferExposure: (memoryIds, at) => { if (memoryIds.length) judgeExposure = { memoryIds, at }; },
        }));
      const judged = rawJudged;
      if (!attentionReadyForFrame(frame)) return false;
      // Revocation or readiness loss may happen while the judge call is in flight: re-read the Frame before any work.
      frame = loadDaemonFrame();
      if (!attentionReadyForFrame(frame)) return false;
      const canPrepare = judged.boundary !== 'notManaged' && autonomyAllows(frame, 'prepare_context');
      const now = new Date();
      const initialLedger = new Ledger(opts.ledgerPath);
      const initialBase = classifyUpgradeBase(initialLedger.all(), result.request, result.allocation);
      if (initialBase.kind === 'diverged') return true; // newer state (user action/repair/other judge) wins; never overwrite it
      const initialInput = initialBase.kind === 'merged' ? initialBase.request : result.request;
      const initialRevision = initialBase.kind === 'merged' ? initialBase.nextRevision : (result.allocation.revision ?? 1) + 1;
      const initial = reallocateWithJudge(initialInput, frame, judged, initialLedger, now, initialRevision, attentionReadyForFrame(frame));
      const initialCarry = initialBase.kind === 'merged' ? initialBase.allocation : result.allocation;
      if (hasMergedMetadata(initialCarry)) initial.allocation = carryMergedAllocation(initial.allocation, initialCarry);
      const request = initial.request;
      const allocation = initial.allocation;
      const initialAllocationKey = JSON.stringify(allocation);
      const initialFrameKey = JSON.stringify(frame);
      const initialLedgerFingerprint = semanticLedgerFingerprint(initialLedger.all());
      let prepared: ReturnType<typeof prepareRequest> | undefined;
      let prepareExposure: { memoryIds: string[]; at: string } | undefined;
      if (canPrepare) {
        prepared = prepareRequest(request, allocation, frame);
        if (opts.config.prepareLlm && !upgradeOpts.skipPrepareModel) {
          const freshPrepareModel = opts.prepareModel ?? createAttentionModel('prepare');
          if (freshPrepareModel && isDeliverableAccept(allocation)) {
            try {
              prepared = await prepareWithModel(request, allocation, frame, freshPrepareModel, opts.prepareModel ? opts.prepareModelId : attentionModelId('prepare'), new Ledger(opts.ledgerPath), {
                deferExposure: (memoryIds, at) => { if (memoryIds.length) prepareExposure = { memoryIds, at }; },
              });
            } catch {
              prepareExposure = undefined;
              // keep template fallback
            }
          }
        }
      }

      await queue.enqueue(async () => {
        // Final commit revalidation: any await above (judge, prepare model) may have seen a revocation,
        // a burst/duplicate merge, or a user action. Re-read, rebase the same decision forward, or skip.
        const commitFrame = loadDaemonFrame();
        if (!attentionReadyForFrame(commitFrame)) return;
        const commitLedger = new Ledger(opts.ledgerPath);
        const commitBase = classifyUpgradeBase(commitLedger.all(), result.request, result.allocation);
        if (commitBase.kind === 'diverged') return; // never write a stale revision over newer state
        const commitInput = commitBase.kind === 'merged' ? commitBase.request : result.request;
        const commitRevision = commitBase.kind === 'merged' ? commitBase.nextRevision : (result.allocation.revision ?? 1) + 1;
        const commitLedgerFingerprint = semanticLedgerFingerprint(commitLedger.all());
        const commitFrameKey = JSON.stringify(commitFrame);
        const commit = reallocateWithJudge(commitInput, commitFrame, judged, commitLedger, now, commitRevision, attentionReadyForFrame(commitFrame));
        const commitCarry = commitBase.kind === 'merged' ? commitBase.allocation : result.allocation;
        if (hasMergedMetadata(commitCarry)) commit.allocation = carryMergedAllocation(commit.allocation, commitCarry);
        const commitRequest = commit.request;
        const commitAllocation = commit.allocation;
        const commitEscapes = commit.escapes;
        // attachDistinction mutates cutRef, so fingerprint the allocation before that.
        const commitAllocationKey = JSON.stringify(commitAllocation);
        const judgeRef = 'judge:' + commitRequest.id + ':' + now.toISOString();
        const commitDistinction = attachDistinction(commitRequest, commitFrame, commitAllocation, 'llm', { judge: judged, judgeRef });
        const canPrepareNow = judged.boundary !== 'notManaged' && autonomyAllows(commitFrame, 'prepare_context');
        let commitPrepared: ReturnType<typeof prepareRequest> | undefined;
        if (canPrepareNow) {
          commitPrepared = prepared && commitAllocationKey === initialAllocationKey
            && commitFrameKey === initialFrameKey && commitLedgerFingerprint === initialLedgerFingerprint
            ? prepared
            : prepareRequest(commitRequest, commitAllocation, commitFrame);
          commitPrepared.autonomy = autonomyAudit(commitFrame, 'prepare_context');
        }
        const ledger = new Ledger(opts.ledgerPath);
        const batch: LedgerEvent[] = [];
        if (judgeExposure) batch.push({ kind: 'memory_exposure', at: judgeExposure.at, requestId: commitRequest.id, stage: 'judge', memoryIds: judgeExposure.memoryIds });
        batch.push(
          { kind: 'judge', at: now.toISOString(), requestId: commitRequest.id, judged, frameRef: judgeFrameRef },
          { kind: 'allocation', at: commitAllocation.decidedAt, allocation: commitAllocation },
          ...allocationCalibrationEvents(commitAllocation, commitAllocation.decidedAt),
        );
        if (commitAllocation.policyRef) batch.push({ kind: 'policy_hit', at: commitAllocation.decidedAt, policyId: commitAllocation.policyRef, requestId: commitRequest.id });
        batch.push({ kind: 'escapes', at: commitAllocation.decidedAt, requestId: commitRequest.id, hits: commitEscapes });
        batch.push({ kind: 'distinction', at: commitDistinction.at, distinction: commitDistinction });
        if (commitPrepared) {
          if (commitPrepared === prepared && prepared?.engine === 'llm' && prepareExposure) batch.push({ kind: 'memory_exposure', at: prepareExposure.at, requestId: commitRequest.id, stage: 'prepare', memoryIds: prepareExposure.memoryIds });
          batch.push({ kind: 'prepared', at: commitPrepared.createdAt, requestId: commitRequest.id, prepared: commitPrepared, frameRef: frameReference(commitFrame) });
        }
        ledger.appendAll(batch);
      });
      return true;
    } catch (error) {
      console.error('[attentiond] judge failed: ' + (error as Error).message);
      // Blocking source decisions defer all Prepare work until after the source is claimed.
      if (!upgradeOpts.skipPrepareModel) void upgradePrepared(result);
      return false;
    }
  }

  const judgeLoops = new Map<string, { inFlight: boolean; pendingBurst: boolean; promise?: Promise<boolean> }>();

  function judgeConfigured(): boolean {
    if (!opts.config.judgeLlm) return false;
    let frame: Frame;
    try { frame = loadDaemonFrame(); } catch { return false; }
    return attentionReadyForFrame(frame) && (opts.judgeFn !== undefined || opts.judgeModel !== undefined || createAttentionModel('judge') != null);
  }

  function latestBurstJudgeTarget(anchorId: string): Extract<IngestResult, { kind: 'ingested' }> | undefined {
    try {
      const events = new Ledger(opts.ledgerPath).all();
      const request = latestRequestSnapshot(events, anchorId);
      const allocation = latestAllocationFor(events, anchorId);
      if (!request || !allocation) return undefined;
      return { kind: 'ingested', request, allocation, escapes: [] };
    } catch {
      return undefined;
    }
  }

  function scheduleJudge(anchorId: string, initial?: IngestResult): Promise<boolean> {
    const existing = judgeLoops.get(anchorId);
    if (existing?.inFlight) {
      // A burst merge while a judge is running: the in-flight verdict cannot see the new text.
      // Mark it and let the same loop re-judge the latest snapshot after this run settles.
      existing.pendingBurst = true;
      return existing.promise ?? Promise.resolve(false);
    }
    if (!judgeConfigured()) return Promise.resolve(false);
    const first = initial ?? latestBurstJudgeTarget(anchorId);
    if (!first) return Promise.resolve(false);
    const state: { inFlight: boolean; pendingBurst: boolean; promise?: Promise<boolean> } = existing ?? { inFlight: false, pendingBurst: false };
    state.inFlight = true;
    state.pendingBurst = false;
    judgeLoops.set(anchorId, state);
    const run = (async (): Promise<boolean> => {
      let next: IngestResult | undefined = first;
      let lastOk = false;
      try {
        while (next) {
          if (next.kind !== 'ingested') break;
          // Only deliverable accepts or authorized low-risk no-attention outcomes need a judge.
          if (!isJudgeCandidate(next.allocation)) break;
          lastOk = await upgradeJudged(next);
          if (!state.pendingBurst) break;
          state.pendingBurst = false;
          const target = latestBurstJudgeTarget(anchorId);
          if (!target || !isJudgeCandidateOutcome(target.allocation)) break;
          next = target;
        }
      } finally {
        state.inFlight = false;
        state.pendingBurst = false;
        if (judgeLoops.get(anchorId) === state) judgeLoops.delete(anchorId);
      }
      return lastOk;
    })();
    state.promise = run;
    return run;
  }

  async function ingestAndUpgrade(request: AttentionRequest, options: { waitForJudge?: boolean; blocking?: boolean; onJudgeResult?: (ok: boolean) => void; shouldAbandon?: () => boolean } = {}): Promise<IngestResult> {
    const ingestOpts = options.blocking ? { holdWhenUnready: false } : undefined;
    let prejudgeFailed = false;
    if (options.waitForJudge && judgeConfigured()) {
      // Blocking source decisions (approval/question/permission) already wait for the Judge. Judge
      // first here too, so notManaged never creates a provisional request or prepared card, and reuse
      // the same verdict for the existing provisional + judged audit revisions.
      let prejudge: Awaited<ReturnType<typeof prejudgeRequest>> | undefined;
      try { prejudge = await prejudgeRequest(request); } catch { prejudge = undefined; prejudgeFailed = true; }
      // The source returned to its native flow while the Judge was awaited: claiming it now would leave a ghost blocker.
      if (options.shouldAbandon?.()) return { kind: 'abandoned', requestId: request.id };
      const judged = prejudge?.judged;
      if (judged) {
        if (judged.boundary === 'notManaged') {
          return { kind: 'not_managed', requestId: request.id, boundary: 'notManaged', ...(judged.boundaryItem ? { boundaryItem: judged.boundaryItem } : {}) };
        }
        const result = await ingest(request, ingestOpts);
        if (options.shouldAbandon?.()) return { kind: 'abandoned', requestId: request.id };
        if (result.kind === 'ingested') {
          let ok = false;
          // Blocking source decisions must not await a Prepare model after the provisional commit and before
          // the source is claimed; the template prepare remains, and no model await can lose readiness mid-claim.
          const upgradeOpts: { skipPrepareModel?: boolean; judgeExposure?: { memoryIds: string[]; at: string }; judgeFrameRef?: ReturnType<typeof frameReference> } = {
            ...(options.blocking ? { skipPrepareModel: true } : {}),
            ...(prejudge?.exposure ? { judgeExposure: prejudge.exposure } : {}),
            judgeFrameRef: prejudge!.frameRef,
          };
          if (isJudgeCandidate(result.allocation)) ok = await upgradeJudged(result, judged, upgradeOpts);
          options.onJudgeResult?.(ok);
          return result;
        }
        if (result.kind === 'merged' && result.burst === true && judgeConfigured()) {
          const pending = scheduleJudge(result.into);
          options.onJudgeResult?.(await pending);
        }
        return result;
      }
    }
    if (options.shouldAbandon?.()) return { kind: 'abandoned', requestId: request.id };
    const result = await ingest(request, ingestOpts);
    if (result.kind === 'ingested') {
      if (options.blocking) {
        // No model work before a blocking source is claimed. If the pre-judge failed, fail closed
        // to the human decision instead of silently treating the provisional allocation as judged.
        if (prejudgeFailed) options.onJudgeResult?.(false);
      } else if (judgeConfigured()) {
        const pending = scheduleJudge(result.request.id, result);
        if (options.waitForJudge) options.onJudgeResult?.(await pending);
        else void pending;
      } else {
        void upgradePrepared(result);
      }
    } else if (result.kind === 'merged' && result.burst === true) {
      // turn2+ of a DSH burst merged into the anchor after its earlier outcome was already judged
      // (or while its judge was in flight / failed). Judge the merged latest snapshot; scheduleJudge
      // coalesces with an in-flight run and only re-judges while the anchor is still auto-absorbed.
      if (judgeConfigured()) void scheduleJudge(result.into);
    }
    return result;
  }

  let pendingJudgeDrain: Promise<void> | undefined;
  let pendingJudgeAgain = false;

  async function prejudgeRequest(request: AttentionRequest): Promise<{ judged: JudgeSnapshot; exposure?: { memoryIds: string[]; at: string }; frameRef: ReturnType<typeof frameReference> }> {
    const frame = loadDaemonFrame();
    if (!attentionReadyForFrame(frame)) throw new Error('Hozo not ready for pre-ingest judge');
    const judgeModel = opts.judgeFn ? undefined : (opts.judgeModel ?? createAttentionModel('judge'));
    if (!opts.judgeFn && !judgeModel) throw new Error('judge unavailable for pre-ingest judge');
    const judgeModelId = opts.judgeModel ? opts.judgeModelId : attentionModelId('judge');
    if (opts.judgeFn) return { judged: await opts.judgeFn(request, frame), frameRef: frameReference(frame) };
    let exposure: { memoryIds: string[]; at: string } | undefined;
    const judged = await judgeRequest(judgeModel, request, frame, judgeModelId, new Ledger(opts.ledgerPath), {
      deferExposure: (memoryIds, at) => { if (memoryIds.length) exposure = { memoryIds, at }; },
    });
    return { judged, frameRef: frameReference(frame), ...(exposure ? { exposure } : {}) };
  }

  /**
   * Judge-first ingestion for non-blocking paths (Claude hooks, source pulls, sentinels).
   * notManaged never enters the ledger; other verdicts keep the existing provisional + judged
   * revision history so allocation/audit behavior is unchanged. A judge failure falls back to
   * the provisional human decision instead of dropping the request.
   */
  async function commitJudgedFirst(request: AttentionRequest): Promise<void> {
    request.receivedAt = request.receivedAt ?? new Date().toISOString();
    if (!judgeConfigured()) { await ingestAndUpgrade(request); return; }
    let prejudge: Awaited<ReturnType<typeof prejudgeRequest>>;
    try { prejudge = await prejudgeRequest(request); } catch (error) {
      console.error('[attentiond] pre-ingest judge failed: ' + (error as Error).message);
      const result = await ingest(request);
      if (result.kind === 'ingested') void upgradePrepared(result);
      else if (result.kind === 'merged' && result.burst === true && judgeConfigured()) void scheduleJudge(result.into);
      return;
    }
    const judged = prejudge.judged;
    if (judged.boundary === 'notManaged') {
      if (request.source === 'sentinel') {
        try {
          // Keep the Judge verdict as audit; dueSentinels uses it for the same 24h throttle as received sentinels.
          new Ledger(opts.ledgerPath).append({ kind: 'judge', at: new Date().toISOString(), requestId: request.id, judged, frameRef: prejudge.frameRef });
        } catch (error) {
          console.error('[attentiond] sentinel notManaged audit write failed: ' + (error instanceof Error ? error.message : String(error)));
        }
      }
      console.error('[attentiond] dropped notManaged request before ingestion: ' + request.id);
      return;
    }
    const result = await ingest(request);
    if (result.kind === 'ingested') {
      const upgradeOpts = { ...(prejudge.exposure ? { judgeExposure: prejudge.exposure } : {}), judgeFrameRef: prejudge.frameRef };
      if (isJudgeCandidate(result.allocation)) await upgradeJudged(result, judged, upgradeOpts);
    } else if (result.kind === 'merged' && result.burst === true) {
      if (judgeConfigured()) void scheduleJudge(result.into);
    }
  }

  async function drainPendingJudge(): Promise<void> {
    await drainSpool(pendingJudgePath, async line => {
      let request: AttentionRequest | undefined;
      try { request = (JSON.parse(line) as { request?: AttentionRequest }).request; } catch { return; }
      if (request) await commitJudgedFirst(request);
    });
  }

  function schedulePendingDrain(): Promise<void> {
    if (pendingJudgeDrain) { pendingJudgeAgain = true; return pendingJudgeDrain; }
    pendingJudgeAgain = false;
    pendingJudgeDrain = (async () => {
      try { await drainPendingJudge(); }
      finally {
        pendingJudgeDrain = undefined;
        if (pendingJudgeAgain) { pendingJudgeAgain = false; void schedulePendingDrain(); }
      }
    })();
    return pendingJudgeDrain;
  }

  const spool = (kind: string, payload: Record<string, unknown>): void => {
    mkdirSync(dirname(spoolPath), { recursive: true });
    appendFileSync(spoolPath, JSON.stringify({ kind, payload }) + '\n', 'utf8');
  };

  async function processHookInner(kind: 'claude' | 'dsh', payload: Record<string, unknown>): Promise<void> {
    const sourceId = kind === 'claude' ? 'claude' : 'dsh';
    if (!isSourceEnabled(sourceId, opts.sourcesPath)) return;
    if (isExcluded(payload, opts.config)) return;
    const request = kind === 'claude' ? normalizeClaudeHook(payload) : normalizeDshEvent(payload);
    if (!request) return;
    // Claude hooks are non-blocking: persist the normalized request and judge before any ledger
    // write, so a notManaged request never creates even a provisional record. DSH turn_end keeps
    // the provisional path because its burst merging needs an anchor while judging.
    if (kind === 'claude' && judgeConfigured()) {
      request.receivedAt = request.receivedAt ?? new Date().toISOString();
      mkdirSync(dirname(pendingJudgePath), { recursive: true });
      appendFileSync(pendingJudgePath, JSON.stringify({ request }) + '\n', 'utf8');
      void schedulePendingDrain();
      writeHeartbeat({ lastHookAt: new Date().toISOString() });
      return;
    }
    await ingestAndUpgrade(request);
    writeHeartbeat({ lastHookAt: new Date().toISOString() });
  }

  async function processHook(kind: 'claude' | 'dsh', payload: Record<string, unknown>): Promise<void> {
    try {
      await processHookInner(kind, payload);
    } finally {
      // R14 F4: reply completion evidence is independent of ingest success. If ingest throws, this
      // still records the turn/end outcome before handleHook spools the payload for replay; a replay
      // runs this finally again and the ledger transition is idempotent.
      if (kind === 'dsh' && payload.kind === 'turn_end') applyDshReplyTurnEnd(new Ledger(opts.ledgerPath), payload);
    }
  }

  /** Blocking source decisions are only claimed when Hozo/A_attn is actually ready; otherwise source native UI handles them. */
  function hookAttnReady(): boolean {
    try { return attentionReadyForFrame(loadDaemonFrame()); } catch { return false; }
  }

  function claudePermissionResponse(payload: Record<string, unknown>, verb: string, m10Message?: string): Record<string, unknown> | void {
    if (verb === 'allow_once') return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: payload.tool_input } } };
    if (verb === 'reject') return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: m10Message || 'Denied by Hozo' } } };
  }

  /** Claude PermissionRequest: ingest, show pending buttons via the shared approval broker, return the HTTP hook decision. */
  async function handleClaudePermission(payload: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown> | void> {
    // AskUserQuestion is handled exclusively by the PreToolUse question hook. A PermissionRequest for it
    // (native fallback after no Hozo decision) is never claimed, carded, waited on, or approved here.
    if (payload.tool_name === 'AskUserQuestion') return {};
    if (!isSourceEnabled('claude', opts.sourcesPath)) return;
    if (isExcluded(payload, opts.config)) return;
    const request = normalizeClaudeHook(payload);
    if (!request) return;
    if (!hookAttnReady()) return;
    const lease = dshApprovals.open(request.id, 'claude.permission');
    if (!lease) return;
    const started = Date.now(); const deadline = started + 550_000;
    let claudeFallbackFired = false;
    // Release to the source native flow before the hook deadline instead of holding the prompt open.
    const timeout = setTimeout(() => { claudeFallbackFired = true; lease.timeout(); }, 520_000); timeout.unref?.();
    const onAbort = () => { lease.cancel(); };
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    let ingestError: Error | undefined;
    const currentIngestError = (): Error | undefined => ingestError;
    const recordIngestFailure = (message: string): void => {
      console.error('[attentiond] Claude permission failed (not spooled): ' + message);
      try {
        const now = new Date().toISOString();
        new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: now, resolution: {
          id: 'res_' + randomUUID(), requestId: request.id, capability: 'claude.permission', status: 'failed', attempt: 1,
          idempotencyKey: resolutionIdempotencyKey(request.id, 'failed'), at: now, settledAt: now, error: message,
        } });
      } catch (error) {
        console.error('[attentiond] Claude permission failure record failed: ' + (error as Error).message);
      }
    };
    try {
      let judgeFailed = false;
      let notManaged = false;
      let notClaimed = false;
      let abandoned = false;
      let ingestedResult: Extract<IngestResult, { kind: 'ingested' }> | undefined;
      const ingestPromise = ingestAndUpgrade(request, { waitForJudge: true, blocking: true, shouldAbandon: () => abandoned, onJudgeResult: (ok) => { if (!ok) judgeFailed = true; } }).then(async (result) => {
        if (result.kind === 'abandoned') {
          notClaimed = true;
          lease.cancel();
          return false;
        }
        if (result.kind === 'not_managed') {
          notManaged = true;
          lease.cancel();
          return false;
        }
        if (result.kind === 'held' || result.kind === 'archived') {
          // Readiness vanished or the record was archived: do not claim the source decision.
          notClaimed = true;
          lease.cancel();
          return false;
        }
        if (result.kind !== 'ingested') {
          // A merged/duplicate id is not a new pending action: fail closed instead of waiting on a decision.
          ingestError = new Error('ingest did not create a new request (' + result.kind + ')');
          lease.cancel();
          return false;
        }
        ingestedResult = result;
        if (!judgeFailed) {
          try {
            const frame = loadDaemonFrame();
            const toolName = typeof request.sourceRef?.toolName === 'string' ? request.sourceRef.toolName : undefined;
            const eventsNow = new Ledger(opts.ledgerPath).all();
            const latestAllocation = [...eventsNow].reverse().find(e => e.kind === 'allocation' && e.allocation.requestIds.includes(request.id));
            const latestJudge = [...eventsNow].reverse().find(e => e.kind === 'judge' && e.requestId === request.id);
            const accepted = latestAllocation?.kind === 'allocation' && isDeliverableAccept(latestAllocation.allocation);
            // Existing allow/reject grants may act only when M10 grounds are judged sufficient.
            const m10Allows = latestJudge?.kind === 'judge' && m10AllowsAutoSourceAction(latestJudge.judged);
            const bounded = accepted && m10Allows && attentionReadyForFrame(frame) ? findBoundedActGrant(frame, 'claude.permission', toolName) : undefined;
            // M10 source return: unified resolution (trusted Judge + semantic/evidence + channel + Frame capability grant).
            const m10Return = latestAllocation?.kind === 'allocation' && latestAllocation.allocation.disposition === 'return' && latestAllocation.allocation.reason === 'm10: source analysis required' && latestJudge?.kind === 'judge' && resolveM10SourceReturn(request, frame, latestJudge.judged).eligible;
            if (m10Return) {
              dshApprovals.auto(request.id, 'reject', { level: frame.autonomy?.level ?? 2, capability: 'm10.source_return', allowed: true });
            } else if (bounded && (bounded.verb === 'allow_once' || bounded.verb === 'reject')) {
              dshApprovals.auto(request.id, bounded.verb, { level: bounded.audit.level, capability: 'bounded_act', allowed: true, grantCapability: bounded.grant.capability, grantVerb: bounded.grant.verb, policyId: bounded.grant.policyId });
            }
          } catch { /* read errors never authorize; leave for the user */ }
        }
        return true;
      }, (error) => {
        // A rejected ingest must not hold the Claude prompt open until the 550s deadline.
        ingestError = error instanceof Error ? error : new Error(String(error));
        lease.cancel();
        return false;
      });
      const decision = await lease.promise;
      if (notManaged || notClaimed) return;
      const errorBeforeDecision = currentIngestError();
      if (errorBeforeDecision) {
        recordIngestFailure('ingest failed: ' + errorBeforeDecision.message);
        return;
      }
      if (claudeFallbackFired && decision.timedOut) {
        abandoned = true;
        const now = new Date().toISOString();
        new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: now, resolution: { id: 'res_' + randomUUID(), requestId: request.id, capability: 'claude.permission', status: 'returned_to_source', attempt: 1, idempotencyKey: resolutionIdempotencyKey(request.id, 'none'), at: now, settledAt: now, error: 'Hozo returned the source decision before its deadline' } });
        return;
      }
      if (decision.verb) {
        const remaining = Math.max(0, deadline - Date.now());
        let abortResolve: (() => void) | undefined;
        const aborted = new Promise<boolean>(resolve => { if (signal?.aborted) resolve(false); else if (signal) { abortResolve = () => resolve(false); signal.addEventListener('abort', abortResolve, { once: true }); } });
        const judgeSettled = await Promise.race([ingestPromise, new Promise<boolean>(resolve => { const t = setTimeout(() => resolve(false), remaining); t.unref?.(); }), aborted]);
        if (abortResolve) signal?.removeEventListener('abort', abortResolve);
        if (!judgeSettled) {
          abandoned = true;
          const now = new Date().toISOString(); const cancelled = signal?.aborted === true;
          const errorDuringRace = currentIngestError();
          if (errorDuringRace) {
            const failed = { id: 'res_' + randomUUID(), requestId: request.id, verb: decision.verb, by: decision.by ?? 'user', capability: 'claude.permission', status: 'failed' as const, attempt: 1, idempotencyKey: resolutionIdempotencyKey(request.id, decision.verb), at: now, settledAt: now, error: 'ingest failed before source decision delivery: ' + errorDuringRace.message };
            new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: now, resolution: failed as ResolutionRecord });
            return;
          }
          const late = { id: 'res_' + randomUUID(), requestId: request.id, verb: decision.verb, by: decision.by ?? 'user', capability: 'claude.permission', status: cancelled ? 'cancelled' as const : 'timeout' as const, attempt: 1, idempotencyKey: resolutionIdempotencyKey(request.id, decision.verb), at: now, settledAt: now, error: cancelled ? 'client aborted before source decision delivery' : 'judge did not settle before the hook deadline' };
          new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: now, resolution: late as ResolutionRecord });
          return;
        }
        if (signal?.aborted) {
          const now = new Date().toISOString();
          const cancelled = { id: 'res_' + randomUUID(), requestId: request.id, verb: decision.verb, by: decision.by ?? 'user', capability: 'claude.permission', status: 'cancelled' as const, attempt: 1, idempotencyKey: resolutionIdempotencyKey(request.id, decision.verb), at: now, settledAt: now, error: 'client aborted before source decision delivery' };
          new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: now, resolution: cancelled as ResolutionRecord });
          return;
        }
      }
      const now = new Date().toISOString();
      const m10ReturnDecision = !!decision.verb && decision.authorization?.capability === 'm10.source_return';
      let m10FeedbackText: string | undefined;
      let m10Meta: ResolutionRecord['m10Feedback'];
      if (m10ReturnDecision) {
        const evs = new Ledger(opts.ledgerPath).all();
        const alloc = [...evs].reverse().find(e => e.kind === 'allocation' && e.allocation.requestIds.includes(request.id));
        const assessment = alloc?.kind === 'allocation' ? alloc.allocation.decision?.assessment : undefined;
        m10FeedbackText = assessment ? renderM10SourceReturn(request, assessment) : 'Hozo M10 decision-sufficiency check: grounds are insufficient; continue analysis before retrying.';
        m10Meta = { channel: 'claude.permission_deny_message', textSha256: createHash('sha256').update(m10FeedbackText).digest('hex'), state: 'pending' };
      }
      const resolution = (decision.verb
        ? { id: 'res_' + randomUUID(), requestId: request.id, verb: decision.verb, by: decision.by ?? 'user', capability: 'claude.permission', status: 'submitted' as const, attempt: 1, idempotencyKey: resolutionIdempotencyKey(request.id, decision.verb), at: now, authorization: decision.authorization, receipt: { at: now, source: 'claude', outcome: decision.outcome, detail: 'claude PermissionRequest HTTP decision submitted; succeeded is recorded only after the hook response is written' } }
        : { id: 'res_' + randomUUID(), requestId: request.id, capability: 'claude.permission', status: decision.timedOut ? 'timeout' as const : decision.outcome === 'cancelled' ? 'cancelled' as const : 'unavailable' as const, attempt: 1, idempotencyKey: resolutionIdempotencyKey(request.id, 'none'), at: now, settledAt: now, error: decision.timedOut ? 'claude permission wait timed out' : 'claude permission cancelled or unavailable' }) as ResolutionRecord;
      if (m10Meta) resolution.m10Feedback = m10Meta;
      new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: now, resolution });
      if (!decision.verb) {
        // Client aborted/cancelled (or the wait ended without a decision): abandon the still-running ingest so it
        // cannot later claim a blocker the source has already taken back.
        abandoned = true;
        return;
      }
      const response = claudePermissionResponse(payload, decision.verb, m10FeedbackText);
      if (response && (decision.outcome === 'allowed-once' || decision.outcome === 'rejected')) {
        (response as Record<string, unknown> & { __hozoAfterDelivered?: () => void }).__hozoAfterDelivered = () => {
          const settledAt = new Date().toISOString();
          const settled: ResolutionRecord = { ...resolution, status: 'succeeded', settledAt, receipt: resolution.receipt ? { ...resolution.receipt, at: settledAt } : resolution.receipt, ...(resolution.m10Feedback ? { m10Feedback: { ...resolution.m10Feedback, state: 'delivered' as const, at: settledAt } } : {}) };
          new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: settledAt, resolution: settled });
        };
      }
      // Prepare is a post-claim upgrade for blocking sources; it must never delay or reverse the claim.
      if (ingestedResult) void upgradePrepared(latestIngestedForPrepare(ingestedResult));
      return response;
    } catch (error) {
      lease.cancel();
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Claude AskUserQuestion PreToolUse: hold the hook until Hozo has a complete answer batch and return an allow + updatedInput. */
  async function handleClaudeQuestion(payload: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    // Failure/timeout/abort/invalid input always returns {} (no hook decision) so Claude keeps its native flow.
    if (!isSourceEnabled('claude', opts.sourcesPath)) return {};
    if (isExcluded(payload, opts.config)) return {};
    const request = normalizeClaudeHook(payload);
    if (!request) return {};
    if (!hookAttnReady()) return {};
    const questions = Array.isArray(request.sourceRef?.questions) ? request.sourceRef.questions as PendingQuestionItem[] : [];
    if (questions.length === 0) return {};
    const rawToolInput = payload.tool_input;
    if (!rawToolInput || typeof rawToolInput !== 'object' || Array.isArray(rawToolInput)) return {};
    const sessionId = typeof request.sourceRef?.sessionId === 'string' ? request.sourceRef.sessionId : '';
    const toolUseId = typeof request.sourceRef?.toolUseId === 'string' ? request.sourceRef.toolUseId : '';
    if (!sessionId || !toolUseId) return {};
    const openedQuestion = dshApprovals.openQuestion(request.id, questions, 'claude.question');
    // A duplicate PreToolUse delivery for the same source-stable session+tool_use_id (while the first
    // hook request is still pending) waits on the same pending question and returns the same answer
    // instead of immediately returning {} (which would send Claude to its native UI while Hozo keeps
    // showing the old pending card). It writes no second ledger record and never cancels the original.
    if (!openedQuestion) {
      const attached = dshApprovals.attachQuestion(request.id);
      if (!attached) return {};
      const duplicateDecision = await attached.promise;
      if (signal?.aborted) return {};
      if (duplicateDecision.outcome === 'answered' && duplicateDecision.answers) {
        const duplicateAnswers = claudeQuestionAnswers(questions, duplicateDecision.answers);
        if (!duplicateAnswers) return {};
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...(rawToolInput as Record<string, unknown>), answers: duplicateAnswers } } };
      }
      return {};
    }
    const lease = openedQuestion;
    const started = Date.now(); const deadline = started + 550_000;
    let claudeFallbackFired = false;
    // Release to the source native flow before the 600s HTTP hook deadline instead of holding the prompt open.
    const timeout = setTimeout(() => { claudeFallbackFired = true; lease.timeout(); }, 520_000); timeout.unref?.();
    const onAbort = () => { lease.cancel(); };
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    const resolutionId = 'res_' + randomUUID();
    const record = (status: ResolutionRecord['status'], decision?: { answered?: boolean }, error?: string, choice?: ResolutionChoice): ResolutionRecord => {
      const now = new Date().toISOString();
      const answered = decision?.answered === true;
      return {
        id: resolutionId, requestId: request.id,
        verb: answered ? 'answer' : undefined,
        by: answered ? 'user' : undefined,
        capability: 'claude.question', status, attempt: 1,
        idempotencyKey: resolutionIdempotencyKey(request.id, answered ? 'answer' : status),
        at: now, settledAt: status === 'submitted' ? undefined : now,
        error,
        ...(choice ? { choice } : {}),
      };
    };
    try {
      let earlyKind: 'not_managed' | 'held' | 'unavailable' | 'abandoned' | undefined;
      let ingestError: Error | undefined;
      let abandoned = false;
      let ingestResult: Extract<IngestResult, { kind: 'ingested' }> | undefined;
      const ingestPromise = ingestAndUpgrade(request, { waitForJudge: true, blocking: true, shouldAbandon: () => abandoned }).then((result) => {
        if (result.kind === 'abandoned') {
          earlyKind = 'abandoned';
          lease.cancel();
          return false;
        }
        if (result.kind === 'not_managed') {
          earlyKind = 'not_managed';
          lease.cancel();
          return false;
        }
        if (result.kind === 'held' || result.kind === 'archived') {
          earlyKind = 'held';
          lease.cancel();
          return false;
        }
        if (result.kind !== 'ingested') {
          earlyKind = 'unavailable';
          lease.cancel();
          return false;
        }
        ingestResult = result;
        return true;
      }, (error) => {
        ingestError = error instanceof Error ? error : new Error(String(error));
        lease.cancel();
        return false;
      });
      // Questions are never auto-answered from actionGrants; the pending gate stays with the user.
      const decision = await lease.promise;
      const ledger = new Ledger(opts.ledgerPath);
      if (earlyKind) return {};
      if (ingestError) {
        try {
          ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('failed', undefined, 'ingest failed: ' + ingestError.message) });
        } catch {}
        return {};
      }
      if (claudeFallbackFired && !(decision.outcome === 'answered' && decision.answers && !signal?.aborted)) {
        abandoned = true;
        try {
          ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('returned_to_source', undefined, 'Hozo returned the source question before its deadline') });
        } catch {}
        return {};
      }
      if (decision.outcome === 'answered' && decision.answers && !signal?.aborted) {
        // Deliver answers only once the request/judge exists; bound that wait by the source deadline.
        const remaining = Math.max(0, deadline - Date.now());
        let abortResolve: (() => void) | undefined;
        const aborted = new Promise<boolean>(resolve => { if (signal?.aborted) resolve(false); else if (signal) { abortResolve = () => resolve(false); signal.addEventListener('abort', abortResolve, { once: true }); } });
        const settled = await Promise.race([ingestPromise, new Promise<boolean>(resolve => { const tm = setTimeout(() => resolve(false), remaining); tm.unref?.(); }), aborted]);
        if (abortResolve) signal?.removeEventListener('abort', abortResolve);
        if (!settled || ingestError || earlyKind) {
          abandoned = true;
          try {
            const reason = earlyKind ? 'source request was not claimed (' + earlyKind + ')' : 'ingest did not settle before the source deadline';
            ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record(signal?.aborted ? 'cancelled' : 'failed', undefined, signal?.aborted ? 'client aborted before answer delivery' : reason) });
          } catch {}
          return {};
        }
        const answersMap = claudeQuestionAnswers(questions, decision.answers);
        if (!answersMap) {
          abandoned = true;
          try { ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('failed', undefined, 'invalid answer batch') }); } catch {}
          return {};
        }
        // N3 W4: content-free choice fields only (counts + whether the first default was not taken); answer text stays out of the ledger.
        const choice = resolutionChoice(questions, decision.answers);
        const submitted = record('submitted', { answered: true }, undefined, choice);
        ledger.append({ kind: 'resolution', at: submitted.at, resolution: submitted });
        // updatedInput replaces the whole tool_input: shallow-copy the original (keeping raw questions intact, including
        // fields Hozo does not project) and add answers. This raw payload stays in memory only for this HTTP response.
        const updatedInput = { ...(rawToolInput as Record<string, unknown>), answers: answersMap };
        const response: Record<string, unknown> = {
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput },
        };
        // Keep the exact submitted answers in memory for PostToolUse evidence matching; never persist answers.
        const key = sessionId + '\u0000' + toolUseId;
        pendingClaudeQuestionAnswers.set(key, { requestId: request.id, resolutionId, sessionId, toolUseId, answers: { ...answersMap }, submittedAt: clockNow() });
        (response as Record<string, unknown> & { __hozoAfterDelivered?: () => void }).__hozoAfterDelivered = () => {
          // The HTTP response was written; this only means the tool may now execute. Success still needs PostToolUse evidence.
          const entry = pendingClaudeQuestionAnswers.get(key);
          if (entry && entry.resolutionId === resolutionId) entry.deliveredAt = Date.now();
        };
        if (ingestResult) void upgradePrepared(latestIngestedForPrepare(ingestResult));
        return response;
      }
      const lateAnswer = decision.outcome === 'answered';
      abandoned = true;
      const status: ResolutionRecord['status'] = lateAnswer ? 'cancelled' : decision.timedOut ? 'timeout' : decision.outcome === 'cancelled' ? 'cancelled' : 'unavailable';
      const error = lateAnswer ? 'client aborted before answer delivery'
        : decision.timedOut ? 'claude question wait timed out'
        : decision.outcome === 'cancelled' ? 'claude question cancelled'
        : 'claude question unavailable';
      try {
        ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record(status, undefined, error) });
      } catch {}
      return {};
    } catch (error) {
      lease.cancel();
      try {
        new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('failed', undefined, (error as Error).message) });
      } catch {}
      return {};
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Claude AskUserQuestion PostToolUse: evidence update only; never creates a request/card. */
  function handleClaudePostToolUse(payload: Record<string, unknown>): void {
    if (payload.hook_event_name !== 'PostToolUse' || payload.tool_name !== 'AskUserQuestion') return;
    const sessionId = typeof payload.session_id === 'string' ? payload.session_id : '';
    const toolUseId = typeof payload.tool_use_id === 'string' ? payload.tool_use_id : '';
    if (!sessionId || !toolUseId) return;
    const key = sessionId + '\u0000' + toolUseId;
    const pending = pendingClaudeQuestionAnswers.get(key);
    if (!pending) return;
    // The in-memory answer mapping is short-lived: after the TTL the record may time out and late evidence never upgrades.
    if (clockNow() - pending.submittedAt >= claudeQuestionAnswerTtlMs) {
      pendingClaudeQuestionAnswers.delete(key);
      return;
    }
    const toolResponse = payload.tool_response;
    if (!toolResponse || typeof toolResponse !== 'object' || Array.isArray(toolResponse)) return;
    const rawAnswers = (toolResponse as Record<string, unknown>).answers;
    if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) return;
    const delivered = Object.entries(rawAnswers as Record<string, unknown>);
    if (delivered.some(([, value]) => typeof value !== 'string')) return;
    const expectedKeys = Object.keys(pending.answers);
    if (delivered.length !== expectedKeys.length) return;
    for (const [question, value] of delivered) {
      if (!Object.prototype.hasOwnProperty.call(pending.answers, question) || pending.answers[question] !== value) return;
    }
    // Only an exact same tool_use_id + answers match can settle a still-submitted resolution. A missing map
    // entry (e.g. daemon restart), mismatching answers, missing tool_response or a non-submitted record never upgrades.
    try {
      const events = new Ledger(opts.ledgerPath).all();
      let current: ResolutionRecord | undefined;
      for (const e of events) if (e.kind === 'resolution' && e.resolution.id === pending.resolutionId) current = e.resolution;
      if (!current || current.capability !== 'claude.question' || current.requestId !== pending.requestId || current.status !== 'submitted') {
        pendingClaudeQuestionAnswers.delete(key);
        return;
      }
      const settledAt = new Date().toISOString();
      const succeeded: ResolutionRecord = {
        ...current,
        status: 'succeeded',
        settledAt,
        receipt: {
          at: settledAt,
          source: 'claude',
          outcome: 'tool_executed',
          detail: 'matching PostToolUse tool_use_id carried exactly the answers Hozo returned; the source tool executed with those answers (not an approval ack, model adoption of the answer, or proof of task completion)',
        },
      };
      new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: settledAt, resolution: succeeded });
      pendingClaudeQuestionAnswers.delete(key);
    } catch (error) {
      console.error('[attentiond] Claude question evidence update failed: ' + (error as Error).message);
    }
  }

  interface PendingClaudeQuestionAnswer {
    requestId: string;
    resolutionId: string;
    sessionId: string;
    toolUseId: string;
    answers: Record<string, string>;
    submittedAt: number;
    deliveredAt?: number;
  }
  const pendingClaudeQuestionAnswers = new Map<string, PendingClaudeQuestionAnswer>();
  async function handleHook(kind: 'claude' | 'dsh', payload: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown> | void> {
    try {
      if (kind === 'claude') {
        const event = payload.hook_event_name;
        if (event === 'PermissionRequest') return await handleClaudePermission(payload, signal);
        if (event === 'PreToolUse') {
          if (payload.tool_name === 'AskUserQuestion') return await handleClaudeQuestion(payload, signal);
          return {};
        }
        if (event === 'PostToolUse') {
          if (payload.tool_name === 'AskUserQuestion') handleClaudePostToolUse(payload);
          return {};
        }
      }
      await processHook(kind, payload);
    } catch (error) {
      if (kind === 'claude' && (payload.hook_event_name === 'PermissionRequest' || payload.hook_event_name === 'PreToolUse' || payload.hook_event_name === 'PostToolUse')) {
        // Do not persist raw PermissionRequest/PreToolUse/PostToolUse payloads (tool_input/tool_response/answers may carry sensitive content)
        // and never replay them without a live HTTP hook/broker.
        console.error('[attentiond] Claude blocking/question hook failed (not spooled): ' + (error as Error).message);
        return {};
      }
      spool(kind, payload);
      console.error('[attentiond] spooled ' + kind + ': ' + (error as Error).message);
    }
  }
  const dshApprovals = new DshApprovalBroker();
  // G1 Codex approval slice: attach (never start/stop) to the already running shared app-server,
  // subscribe with thread/resume, and claim only commandExecution/fileChange approval requests.
  const { outcomeTtlMs: codexOutcomeTtlMs, ...codexAttacherOverrides } = opts.codexAppServer ?? {};
  let codexAttacher: CodexAppServerAttacher | undefined;
  const codexApprovals = new CodexApprovalBridge({
    broker: dshApprovals,
    ledgerPath: opts.ledgerPath,
    isEnabled: () => { try { return isSourceEnabled('codex', opts.sourcesPath); } catch { return false; } },
    isReady: () => hookAttnReady(),
    isExcluded: (event) => isExcluded({ session_id: event.threadId, cwd: event.facts.cwd }, opts.config),
    ingest: async (request, ingestOpts) => {
      const result = await ingestAndUpgrade(request, {
        waitForJudge: true, blocking: true, shouldAbandon: ingestOpts.shouldAbandon,
      });
      // Blocking claim first; Prepare is only a post-claim upgrade and never delays the source decision.
      if (result.kind === 'ingested') void upgradePrepared(latestIngestedForPrepare(result));
      return { kind: result.kind };
    },
    respond: async (event, decision) => {
      if (!codexAttacher) throw new Error('Codex app-server is not attached');
      await codexAttacher.respondApproval(event, decision);
    },
    nowMs: clockNow,
    ...(codexOutcomeTtlMs !== undefined ? { outcomeTtlMs: codexOutcomeTtlMs } : {}),
  });
  // G1 Codex structured-question slice: claims only item/tool/requestUserInput when the source is
  // enabled, Hozo is ready and the request is visible/answerable (secret or malformed ones stay native).
  const codexQuestions = new CodexQuestionBridge({
    broker: dshApprovals,
    ledgerPath: opts.ledgerPath,
    isEnabled: () => { try { return isSourceEnabled('codex', opts.sourcesPath); } catch { return false; } },
    isReady: () => hookAttnReady(),
    isExcluded: (event) => {
      // requestUserInput params carry no cwd; use the cwd captured from the thread/resume response.
      // excludeSessionIds still applies. When the cwd is unknown and the user configured excludeCwd,
      // fail closed (leave the question with the source/native UI) instead of risking an excluded cwd.
      if (isExcluded({ session_id: event.threadId }, opts.config)) return true;
      const cwd = codexAttacher?.threadCwd(event.threadId);
      if (cwd === undefined) return opts.config.excludeCwd.some((item) => item.trim().length > 0);
      return isExcluded({ session_id: event.threadId, cwd }, opts.config);
    },
    ingest: async (request, ingestOpts) => {
      const result = await ingestAndUpgrade(request, {
        waitForJudge: true, blocking: true, shouldAbandon: ingestOpts.shouldAbandon,
      });
      if (result.kind === 'ingested') void upgradePrepared(latestIngestedForPrepare(result));
      return { kind: result.kind };
    },
    respond: async (event, answers) => {
      if (!codexAttacher) throw new Error('Codex app-server is not attached');
      await codexAttacher.respondUserInput(event, answers);
    },
    nowMs: clockNow,
    ...(codexOutcomeTtlMs !== undefined ? { outcomeTtlMs: codexOutcomeTtlMs } : {}),
  });
  let codexReplyRunner: CodexReplyRunner | undefined;
  codexAttacher = new CodexAppServerAttacher({
    ...codexAttacherOverrides,
    onEvent: (event) => {
      codexApprovals.handleEvent(event);
      codexQuestions.handleEvent(event);
      if (event.type === 'turnCompleted') codexReplyRunner?.handleTurnCompleted(event);
    },
    onClose: () => {
      codexApprovals.detach('connection-lost');
      codexQuestions.detach('connection-lost');
      codexReplyRunner?.handleDetach('connection_lost');
    },
  });
  // G1 Codex reply slice: a durable reply record drives preflight (mapping + attached + idle) and
  // exactly one turn/start on the shared app-server. It never creates threads, steers or auto-retries.
  codexReplyRunner = opts.codexReplyRunner ?? createCodexReplyRunner({
    ledgerPath: opts.ledgerPath,
    appServer: codexAttacher,
    isEnabled: () => { try { return isSourceEnabled('codex', opts.sourcesPath); } catch { return false; } },
    nowMs: clockNow,
  });
  let codexAttachmentActive = false;
  let closing = false;
  // A previous process may have died while a codex.approval resolution was still submitted; without
  // this process's live bridge entry that outcome can never be confirmed. Settle it immediately as
  // unconfirmed/timeout (terminal Codex receipt), even if the Codex source is disabled now.
  try { codexApprovals.recoverSubmittedFromLedger(clockNow()); } catch (error) { console.error('[attentiond] codex approval restart recovery failed: ' + (error as Error).message); }
  try { codexQuestions.recoverFromLedger(clockNow()); } catch (error) { console.error('[attentiond] codex question restart recovery failed: ' + (error as Error).message); }
  // A previous daemon process may have died while a Codex reply was submitting/running: the turn may
  // exist on the app-server, so it is unconfirmed (never success, never auto-retried).
  try { reconcileCodexRepliesOnRestart(new Ledger(opts.ledgerPath), new Date(clockNow())); } catch (error) { console.error('[attentiond] codex reply restart recovery failed: ' + (error as Error).message); }
  const syncCodexAttachment = (): void => {
    if (closing) return;
    let enabled = false;
    try { enabled = isSourceEnabled('codex', opts.sourcesPath); } catch { enabled = false; }
    if (enabled && !codexAttachmentActive) {
      codexAttachmentActive = true;
      codexAttacher?.start();
    } else if (!enabled && codexAttachmentActive) {
      codexAttachmentActive = false;
      codexApprovals.detach('source-disabled');
      codexQuestions.detach('source-disabled');
      codexReplyRunner?.handleDetach('source_disabled');
      void codexAttacher?.stop();
    }
  };
  const pendingApprovalAcks = new Map<string, { outcome: string; timer: NodeJS.Timeout; m10Sha?: string; finish: (feedbackInjected?: boolean) => void }>();
  const pendingQuestionAcks = new Map<string, { timer: NodeJS.Timeout; finish: () => void }>();

  /** DSH approval/request: ingest the request, hold the answerer until Hozo gets a user decision. */
  async function handleDshApproval(payload: Record<string, unknown>, signal: AbortSignal): Promise<HookApprovalResult> {
    if (!isSourceEnabled('dsh', opts.sourcesPath)) return { handled: false };
    if (isExcluded(payload, opts.config)) return { handled: false };
    const request = normalizeDshApproval(payload);
    if (!request) return { handled: false };
    if (!hookAttnReady()) return { handled: false };
    const lease = dshApprovals.open(request.id);
    if (!lease) return { handled: false };
    const deadlineMs = dshResponseDeadlineMs(request);
    // The server owns timeout: return to the source native UI before the lease expires; a closed connection is only a cancel.
    const totalMs = Math.max(0, deadlineMs - Date.now());
    const safetyMs = Math.min(30_000, Math.floor(totalMs / 4));
    let fallbackFired = false;
    const deadlineTimer = Number.isFinite(deadlineMs) ? setTimeout(() => { fallbackFired = true; lease.timeout(); }, Math.max(0, totalMs - safetyMs)) : undefined;
    const onAbort = () => { lease.cancel(); };
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    const resolutionId = 'res_' + randomUUID();
    const record = (status: ResolutionRecord['status'], decision?: { verb?: string; outcome?: string; by?: 'user' | 'a_attn'; authorization?: ResolutionAuthorization }, error?: string): ResolutionRecord => {
      const now = new Date().toISOString();
      return {
        id: resolutionId, requestId: request.id, verb: decision?.verb, by: decision?.verb ? (decision.by ?? 'user') : undefined,
        capability: 'dsh.approval', status, attempt: 1,
        idempotencyKey: resolutionIdempotencyKey(request.id, decision?.verb ?? status),
        at: now, settledAt: status === 'submitted' ? undefined : now,
        receipt: decision?.outcome ? { at: now, source: 'dsh', outcome: decision.outcome, detail: 'dsh approval/request answerer' } : undefined,
        authorization: decision?.authorization,
        error,
      };
    };
    try {
      let judgeFailed = false;
      let earlyKind: 'not_managed' | 'held' | 'unavailable' | 'abandoned' | undefined;
      let ingestError: Error | undefined;
      let abandoned = false;
      let ingestResult: Extract<IngestResult, { kind: 'ingested' }> | undefined;
      // Start ingestion without blocking the HTTP response: a slow Judge must not hold the source past its lease.
      const ingestPromise = ingestAndUpgrade(request, { waitForJudge: true, blocking: true, shouldAbandon: () => abandoned, onJudgeResult: (ok) => { if (!ok) judgeFailed = true; } }).then(async (result) => {
        if (result.kind === 'abandoned') {
          earlyKind = 'abandoned';
          lease.cancel();
          return false;
        }
        if (result.kind === 'not_managed') {
          earlyKind = 'not_managed';
          lease.cancel();
          return false;
        }
        if (result.kind === 'held' || result.kind === 'archived') {
          // Readiness vanished or the record was archived: do not claim the blocker or record it as a failure.
          earlyKind = 'held';
          lease.cancel();
          return false;
        }
        if (result.kind !== 'ingested') {
          earlyKind = 'unavailable';
          lease.cancel();
          return false;
        }
        ingestResult = result;
        // A3 bounded_act: after any judge upgrade has settled, use the latest allocation; only an accepted request can be acted on.
        // If a configured judge failed to settle, fail closed: never auto-answer from the pre-judge allocation.
        const eventsNow = new Ledger(opts.ledgerPath).all();
        const latestAllocation = [...eventsNow].reverse().find(e => e.kind === 'allocation' && e.allocation.requestIds.includes(request.id));
        const latestJudge = [...eventsNow].reverse().find(e => e.kind === 'judge' && e.requestId === request.id);
        const m10Allows = latestJudge?.kind === 'judge' && m10AllowsAutoSourceAction(latestJudge.judged);
        const finalAllocation = latestAllocation?.kind === 'allocation' ? latestAllocation.allocation : result.allocation;
        let m10Return = false;
        if (!judgeFailed && latestJudge?.kind === 'judge' && latestAllocation?.kind === 'allocation'
          && latestAllocation.allocation.disposition === 'return' && latestAllocation.allocation.reason === 'm10: source analysis required') {
          try { m10Return = resolveM10SourceReturn(request, loadDaemonFrame(), latestJudge.judged).eligible; } catch { m10Return = false; }
        }
        if (m10Return) {
          try {
            const frame = loadDaemonFrame();
            dshApprovals.auto(request.id, 'reject', { level: frame.autonomy?.level ?? 2, capability: 'm10.source_return', allowed: true });
          } catch { /* read errors never authorize; leave for the user */ }
        } else if (!judgeFailed && m10Allows && isDeliverableAccept(finalAllocation)) {
          try {
            const frame = loadDaemonFrame();
            const toolName = typeof request.sourceRef?.toolName === 'string' ? request.sourceRef.toolName : undefined;
            const bounded = attentionReadyForFrame(frame) ? findBoundedActGrant(frame, 'dsh.approval', toolName) : undefined;
            if (bounded && (bounded.verb === 'allow_once' || bounded.verb === 'reject')) {
              dshApprovals.auto(request.id, bounded.verb, {
                level: bounded.audit.level,
                capability: 'bounded_act',
                allowed: true,
                grantCapability: bounded.grant.capability,
                grantVerb: bounded.grant.verb,
                policyId: bounded.grant.policyId,
              });
            }
          } catch {
            // Read errors never authorize an action; the pending decision stays with the user.
          }
        }
        return true;
      }, (error) => {
        ingestError = error instanceof Error ? error : new Error(String(error));
        lease.cancel();
        return false;
      });
      const decision = await lease.promise;
      const ledger = new Ledger(opts.ledgerPath);
      if (earlyKind) {
        if (earlyKind === 'unavailable') return { handled: true, outcome: 'unavailable' };
        return { handled: false };
      }
      if (ingestError) {
        try {
          ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('failed', undefined, 'ingest failed: ' + ingestError.message) });
        } catch {}
        return { handled: true, outcome: 'unavailable' };
      }
      if (fallbackFired && !decision.verb) {
        abandoned = true;
        ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('returned_to_source', undefined, 'Hozo returned the source approval before its deadline') });
        return { handled: false };
      }
      if (decision.verb) {
        // A decision can only be delivered after the request/judge exists; bound that wait by the source deadline.
        const remaining = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - Date.now()) : 30_000;
        let abortResolve: (() => void) | undefined;
        const aborted = new Promise<boolean>(resolve => { if (signal.aborted) resolve(false); else { abortResolve = () => resolve(false); signal.addEventListener('abort', abortResolve, { once: true }); } });
        const settled = await Promise.race([ingestPromise, new Promise<boolean>(resolve => { const tm = setTimeout(() => resolve(false), remaining); tm.unref?.(); }), aborted]);
        if (abortResolve) signal.removeEventListener('abort', abortResolve);
        if (!settled || ingestError || earlyKind) {
          abandoned = true;
          const cancelled = signal.aborted === true;
          try {
            ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record(cancelled ? 'cancelled' : 'failed', decision, cancelled ? 'client aborted before source decision delivery' : 'ingest did not settle before the source deadline') });
          } catch {}
          return { handled: true, outcome: 'unavailable' };
        }
      }
      const m10ReturnDecision = !!decision.verb && decision.authorization?.capability === 'm10.source_return';
      let m10FeedbackText: string | undefined;
      let m10Sha: string | undefined;
      if (m10ReturnDecision) {
        const evs = new Ledger(opts.ledgerPath).all();
        const alloc = [...evs].reverse().find(e => e.kind === 'allocation' && e.allocation.requestIds.includes(request.id));
        const assessment = alloc?.kind === 'allocation' ? alloc.allocation.decision?.assessment : undefined;
        m10FeedbackText = assessment ? renderM10SourceReturn(request, assessment) : 'Hozo M10 decision-sufficiency check: grounds are insufficient; continue analysis before retrying.';
        m10Sha = createHash('sha256').update(m10FeedbackText).digest('hex');
      }
      if (decision.verb) {
        const submitted = record('submitted', decision);
        if (m10Sha) submitted.m10Feedback = { channel: 'dsh.agent_inject', textSha256: m10Sha, state: 'pending' };
        ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: submitted });
      }
      if (decision.verb && ingestResult) void upgradePrepared(latestIngestedForPrepare(ingestResult));
      const ok = decision.outcome === 'allowed-once' || decision.outcome === 'rejected';
      const status = ok ? 'succeeded' : decision.timedOut ? 'timeout' : decision.outcome === 'cancelled' ? 'cancelled' : 'unavailable';
      if (ok) {
        // The source must explicitly acknowledge the closed outcome before we may call it done.
        const timer = setTimeout(() => {
          if (!pendingApprovalAcks.delete(resolutionId)) return;
          try { new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('timeout', decision, 'source acknowledgement timeout') }); } catch {}
        }, 30_000);
        timer.unref?.();
        pendingApprovalAcks.set(resolutionId, { outcome: decision.outcome ?? '', timer, ...(m10Sha ? { m10Sha } : {}), finish: (feedbackInjected?: boolean) => {
          const settled = record('succeeded', decision);
          if (m10Sha) settled.m10Feedback = { channel: 'dsh.agent_inject', textSha256: m10Sha, state: feedbackInjected === true ? 'delivered' : 'failed', at: new Date().toISOString(), sourceAck: true };
          new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: new Date().toISOString(), resolution: settled });
        } });
        return { handled: true, outcome: decision.outcome, resolutionId, ackUrl: '/hook/dsh/approval/ack', ...(m10FeedbackText ? { m10Feedback: m10FeedbackText } : {}) };
      }
      if (!decision.verb) abandoned = true;
      ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record(status, decision) });
      return { handled: true, outcome: decision.outcome };
    } catch (error) {
      lease.cancel();
      try {
        const ledger = new Ledger(opts.ledgerPath);
        ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('failed', undefined, (error as Error).message) });
      } catch {}
      return { handled: true, outcome: 'unavailable' };
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  function settleDshApprovalAck(payload: Record<string, unknown>): { ok: boolean; error?: string } {
    const id = typeof payload.resolutionId === 'string' ? payload.resolutionId : '';
    const outcome = typeof payload.outcome === 'string' ? payload.outcome : '';
    const pending = pendingApprovalAcks.get(id);
    if (pending) {
      if (!outcome || outcome !== pending.outcome) return { ok: false, error: 'outcome required and must match' };
      if (pending.m10Sha && payload.feedbackInjected !== true) return { ok: false, error: 'M10 feedback injection receipt required' };
      clearTimeout(pending.timer);
      pendingApprovalAcks.delete(id);
      pending.finish(payload.feedbackInjected === true);
      return { ok: true };
    }
    // The in-memory timer/outcome is gone after a daemon restart. The ledger's submitted resolution
    // is durable; a matching source acknowledgement may still settle it, otherwise the tick sweep times it out.
    const durable = settleSubmittedResolutionFromAck(new Ledger(opts.ledgerPath), { resolutionId: id, outcome, capabilities: ['dsh.approval'], feedbackInjected: payload.feedbackInjected });
    return durable.ok ? { ok: true, ...(durable.idempotent ? { idempotent: true } : {}) } : { ok: false, error: durable.error };
  }

  function settleDshQuestionAck(payload: Record<string, unknown>): { ok: boolean; error?: string } {
    const id = typeof payload.resolutionId === 'string' ? payload.resolutionId : '';
    const pending = pendingQuestionAcks.get(id);
    if (pending) {
      if (payload.outcome !== undefined && payload.outcome !== 'answered') return { ok: false, error: 'invalid outcome' };
      clearTimeout(pending.timer);
      pendingQuestionAcks.delete(id);
      pending.finish();
      return { ok: true };
    }
    const durable = settleSubmittedResolutionFromAck(new Ledger(opts.ledgerPath), { resolutionId: id, outcome: typeof payload.outcome === 'string' ? payload.outcome : 'answered', capabilities: ['dsh.question'] });
    return durable.ok ? { ok: true, ...(durable.idempotent ? { idempotent: true } : {}) } : { ok: false, error: durable.error };
  }

  /** E1 DSH user-questions/request: ingest, hold until Hozo has a complete answer batch. */
  async function handleDshQuestion(payload: Record<string, unknown>, signal: AbortSignal): Promise<HookQuestionResult> {
    if (!isSourceEnabled('dsh', opts.sourcesPath)) return { handled: false };
    if (isExcluded(payload, opts.config)) return { handled: false };
    const request = normalizeDshQuestion(payload);
    if (!request) return { handled: false };
    if (!hookAttnReady()) return { handled: false };
    const questions = Array.isArray(request.sourceRef?.questions) ? request.sourceRef.questions as PendingQuestionItem[] : [];
    if (questions.length === 0) return { handled: false };
    const lease = dshApprovals.openQuestion(request.id, questions);
    if (!lease) return { handled: false };
    const deadlineMs = dshResponseDeadlineMs(request);
    const totalMs = Math.max(0, deadlineMs - Date.now());
    const safetyMs = Math.min(30_000, Math.floor(totalMs / 4));
    let fallbackFired = false;
    const deadlineTimer = Number.isFinite(deadlineMs) ? setTimeout(() => { fallbackFired = true; lease.timeout(); }, Math.max(0, totalMs - safetyMs)) : undefined;
    deadlineTimer?.unref?.();
    const onAbort = () => { lease.cancel(); };
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    const resolutionId = 'res_' + randomUUID();
    const record = (status: ResolutionRecord['status'], decision?: { outcome?: string; answered?: boolean }, error?: string, choice?: ResolutionChoice): ResolutionRecord => {
      const now = new Date().toISOString();
      const answered = decision?.answered === true;
      return {
        id: resolutionId, requestId: request.id,
        verb: answered ? 'answer' : undefined,
        by: answered ? 'user' : undefined,
        capability: 'dsh.question', status, attempt: 1,
        idempotencyKey: resolutionIdempotencyKey(request.id, answered ? 'answer' : status),
        at: now, settledAt: status === 'submitted' ? undefined : now,
        receipt: decision?.outcome ? { at: now, source: 'dsh', outcome: decision.outcome, detail: 'dsh user-questions/request answerer' } : undefined,
        error,
        ...(choice ? { choice } : {}),
      };
    };
    try {
      let earlyKind: 'not_managed' | 'held' | 'unavailable' | 'abandoned' | undefined;
      let ingestError: Error | undefined;
      let abandoned = false;
      let ingestResult: Extract<IngestResult, { kind: 'ingested' }> | undefined;
      // Ingestion (including a slow Judge) runs in parallel with the lease so the question can return to native in time.
      const ingestPromise = ingestAndUpgrade(request, { waitForJudge: true, blocking: true, shouldAbandon: () => abandoned }).then((result) => {
        if (result.kind === 'abandoned') {
          earlyKind = 'abandoned';
          lease.cancel();
          return false;
        }
        if (result.kind === 'not_managed') {
          earlyKind = 'not_managed';
          lease.cancel();
          return false;
        }
        if (result.kind === 'held' || result.kind === 'archived') {
          earlyKind = 'held';
          lease.cancel();
          return false;
        }
        if (result.kind !== 'ingested') {
          earlyKind = 'unavailable';
          lease.cancel();
          return false;
        }
        ingestResult = result;
        return true;
      }, (error) => {
        ingestError = error instanceof Error ? error : new Error(String(error));
        lease.cancel();
        return false;
      });
      // E1: questions are never auto-answered from actionGrants; the pending gate stays with the user.
      const decision = await lease.promise;
      const ledger = new Ledger(opts.ledgerPath);
      if (earlyKind) {
        if (earlyKind === 'unavailable') return { handled: true, outcome: 'unavailable' };
        return { handled: false };
      }
      if (ingestError) {
        try {
          ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('failed', { outcome: 'unavailable' }, 'ingest failed: ' + ingestError.message) });
        } catch {}
        return { handled: true, outcome: 'unavailable' };
      }
      if (fallbackFired && !(decision.outcome === 'answered' && decision.answers && !signal.aborted)) {
        abandoned = true;
        ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('returned_to_source', undefined, 'Hozo returned the source question before its deadline') });
        return { handled: false };
      }
      if (decision.outcome === 'answered' && decision.answers && !signal.aborted) {
        // Deliver answers only once the request/judge exists; bound that wait by the source deadline.
        const remaining = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - Date.now()) : 30_000;
        let abortResolve: (() => void) | undefined;
        const aborted = new Promise<boolean>(resolve => { if (signal.aborted) resolve(false); else { abortResolve = () => resolve(false); signal.addEventListener('abort', abortResolve, { once: true }); } });
        const settled = await Promise.race([ingestPromise, new Promise<boolean>(resolve => { const tm = setTimeout(() => resolve(false), remaining); tm.unref?.(); }), aborted]);
        if (abortResolve) signal.removeEventListener('abort', abortResolve);
        if (!settled || ingestError || earlyKind) {
          abandoned = true;
          try {
            ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record(signal.aborted ? 'cancelled' : 'failed', { outcome: 'unavailable' }, signal.aborted ? 'client aborted before answer delivery' : 'ingest did not settle before the source deadline') });
          } catch {}
          return { handled: false };
        }
        // N3 W4: content-free choice fields only (counts + whether the first default was not taken); answers text stays out of the ledger.
        const choice = resolutionChoice(questions, decision.answers);
        const submitted = record('submitted', { outcome: 'answered', answered: true }, undefined, choice);
        ledger.append({ kind: 'resolution', at: submitted.at, resolution: submitted });
        const settledAt = new Date().toISOString();
        const answers = decision.answers.map(answer => ({
          id: answer.id,
          selected: [...answer.selected],
          ...(answer.custom !== undefined ? { custom: answer.custom } : {}),
        }));
        const ackTimer = setTimeout(() => {
          if (!pendingQuestionAcks.delete(resolutionId)) return;
          try { ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('timeout', { outcome: 'answered' }, 'source acknowledgement timeout') }); } catch {}
        }, 30_000);
        ackTimer.unref?.();
        pendingQuestionAcks.set(resolutionId, { timer: ackTimer, finish: () => {
          const settledAt = new Date().toISOString();
          const succeeded: ResolutionRecord = { ...submitted, status: 'succeeded', settledAt, receipt: { at: settledAt, source: 'dsh', outcome: 'answered', detail: 'dsh user-questions/request answerer acked by plugin' } };
          new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: settledAt, resolution: succeeded });
        } });
        if (ingestResult) void upgradePrepared(latestIngestedForPrepare(ingestResult));
        return {
          handled: true,
          outcome: 'answered',
          answers,
          resolutionId,
          ackUrl: '/hook/dsh/question/ack',
        };
      }
      const lateAnswer = decision.outcome === 'answered';
      abandoned = true;
      const status: ResolutionRecord['status'] = lateAnswer ? 'cancelled' : decision.timedOut ? 'timeout' : decision.outcome === 'cancelled' ? 'cancelled' : 'unavailable';
      const outcome = lateAnswer ? 'cancelled' : decision.outcome;
      ledger.append({
        kind: 'resolution', at: new Date().toISOString(),
        resolution: record(status, { outcome }, lateAnswer ? 'client aborted before answer delivery' : undefined),
      });
      return { handled: true, outcome };
    } catch (error) {
      lease.cancel();
      try {
        new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('failed', { outcome: 'unavailable' }, (error as Error).message) });
      } catch {}
      return { handled: true, outcome: 'unavailable' };
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  async function drainRetry(): Promise<void> {
    await drainSpool(spoolPath, async (line) => {
      const item = JSON.parse(line) as { kind: 'claude' | 'dsh'; payload: Record<string, unknown> };
      // Legacy pre-fix spool may contain raw PermissionRequest lines; a retry here has no live HTTP broker, so drop rather than create a ghost pending.
      if (item.kind === 'claude' && (item.payload.hook_event_name === 'PermissionRequest' || item.payload.hook_event_name === 'PreToolUse' || item.payload.hook_event_name === 'PostToolUse')) { console.error('[attentiond] dropped legacy Claude blocking/question retry (no live broker)'); return; }
      await processHook(item.kind, item.payload);
    });
  }

  let ticking = false;
  async function tick(): Promise<void> {
    if (ticking || closing) return;
    ticking = true;
    // The initial tick can run real Judge/Prepare calls for several held items; keep health fresh from the
    // first moment so Electron's daemon startup/liveness checks do not mistake model latency for a dead daemon.
    try { writeHeartbeat({ lastTickAt: new Date().toISOString() }); } catch {}
    let tickFailure: string | undefined;
    try {
      if (opts.tickGate) await opts.tickGate();
      if (closing) return;
      if (opts.maintainPolicies === true && Date.now() - lastPolicyMaintenanceAt >= 3_600_000) runPolicyMaintenance();
      if (opts.scanFriction === true && Date.now() - lastFrictionScanAt >= 15 * 60_000) { runFrictionScan(); runReadinessWatch(); }
      void schedulePendingDrain();
      await drainRetry();
      syncCodexAttachment();
      try { codexApprovals.recoverSubmittedFromLedger(clockNow()); } catch (error) { console.error('[attentiond] codex approval restart recovery failed: ' + (error as Error).message); }
      try { codexQuestions.recoverFromLedger(clockNow()); } catch (error) { console.error('[attentiond] codex question restart recovery failed: ' + (error as Error).message); }
      try { codexApprovals.pruneExpired(clockNow()); } catch (error) { console.error('[attentiond] codex approval outcome sweep failed: ' + (error as Error).message); }
      try { codexQuestions.pruneExpired(clockNow()); } catch (error) { console.error('[attentiond] codex question outcome sweep failed: ' + (error as Error).message); }
      try { sweepDshReplyTimeouts(new Ledger(opts.ledgerPath), Date.now()); } catch (error) { console.error('[attentiond] reply timeout sweep failed: ' + (error as Error).message); }
      try { sweepClaudeReplyTimeouts(new Ledger(opts.ledgerPath), Date.now()); } catch (error) { console.error('[attentiond] claude reply timeout sweep failed: ' + (error as Error).message); }
      try { codexReplyRunner?.sweep(clockNow()); } catch (error) { console.error('[attentiond] codex reply timeout sweep failed: ' + (error as Error).message); }
      try {
        // Prune expired Claude question answer mappings BEFORE sweeping so active ones stay submitted until the TTL.
        const pruneNow = clockNow();
        const pruneBefore = pruneNow - claudeQuestionAnswerTtlMs;
        for (const [key, entry] of pendingClaudeQuestionAnswers) if (entry.submittedAt < pruneBefore) pendingClaudeQuestionAnswers.delete(key);
      } catch {}
      try {
        // Skip live in-process ack timers and active Claude question answer mappings; they own their evidence window.
        sweepSubmittedResolutions(new Ledger(opts.ledgerPath), clockNow(), {
          skipIds: [...pendingApprovalAcks.keys(), ...pendingQuestionAcks.keys(), ...[...pendingClaudeQuestionAnswers.values()].map(entry => entry.resolutionId), ...codexApprovals.activeResolutionIds(), ...codexQuestions.activeResolutionIds()],
        });
      } catch (error) { console.error('[attentiond] resolution receipt timeout sweep failed: ' + (error as Error).message); }
      const sources = loadSources(opts.sourcesPath);
      const cursor = loadCursor();
      const sourceStatus = readSourceStatus();
      for (const [id, src] of Object.entries(sources.sources)) {
        if (!src.enabled || src.paths.length === 0) continue;
        if (id !== 'codex' && id !== 'claude' && !src.adapter) continue;
        try {
          const sourceCursor = cursor[id] ?? {};
          const hasCursor = Object.keys(sourceCursor as Record<string, unknown>).length > 0;
          const result = pullSource(id, src, sourceCursor, { backfill: src.backfill === true && !hasCursor });
          for (const request of result.requests) {
            await commitJudgedFirst(request);
          }
          cursor[id] = result.cursor;
          saveCursor(cursor);
          sourceStatus[id] = {
            at: new Date().toISOString(), count: result.requests.length, warnings: result.warnings.length,
            error: result.warnings.length > 0 ? result.warnings.slice(0, 3).join('; ').slice(0, 400) : null,
          };
          for (const warning of result.warnings) console.error('[attentiond] ' + id + ': ' + warning);
        } catch (error) {
          sourceStatus[id] = { at: new Date().toISOString(), error: (error as Error).message };
          console.error('[attentiond] ' + id + ' failed: ' + (error as Error).message);
        }
      }
      saveSourceStatus(sourceStatus);
      // Sentinels / memory review are A_attn-driven choices: skip them entirely when Judge+Prepare not ready.
      let tickFrame: Frame | undefined;
      try { tickFrame = loadDaemonFrame(); } catch {}
      if (tickFrame && attentionReadyForFrame(tickFrame)) {
        const ledger = new Ledger(opts.ledgerPath);
        // Held backlog is evaluated and advanced into the normal lifecycle once A_attn is ready (bounded per tick).
        try {
          // Respect the same judge/prepare LLM opt-outs as every other daemon model path.
          const heldJudgeModel = opts.config.judgeLlm ? (opts.judgeFn ? undefined : (opts.judgeModel ?? createAttentionModel('judge'))) : undefined;
          if (opts.config.judgeLlm && (opts.judgeFn || heldJudgeModel)) {
            await advanceHeldRequests({
              ledger: new Ledger(opts.ledgerPath),
              frame: tickFrame,
              frameNow: () => loadDaemonFrame(),
              limit: 4,
              judgeFn: opts.judgeFn ? (req, fr) => opts.judgeFn!(req, fr) : undefined,
              judgeModel: heldJudgeModel,
              judgeModelId: opts.judgeModel ? opts.judgeModelId : attentionModelId('judge'),
              prepareModel: opts.config.prepareLlm ? (opts.prepareModel ?? createAttentionModel('prepare')) : undefined,
              prepareModelId: opts.prepareModel ? opts.prepareModelId : attentionModelId('prepare'),
              readyNow: () => { try { return attentionReadyForFrame(loadDaemonFrame()); } catch { return false; } },
              onProgress: () => { try { writeHeartbeat({ lastTickAt: new Date().toISOString() }); } catch {} },
            });
          }
        } catch (error) {
          console.error('[attentiond] held evaluation failed: ' + (error instanceof Error ? error.message : String(error)));
        }
        for (const request of dueSentinels(ledger.all(), new Date(clockNow()))) {
          try {
            await commitJudgedFirst(request);
          } catch (error) {
            console.error('[attentiond] sentinel failed: ' + (error as Error).message);
          }
        }
        try {
          const reviewLedger = new Ledger(opts.ledgerPath);
          const reviewPath = join(dirname(opts.ledgerPath), 'workspace', 'state', 'memory', 'review.json');
          const reviewFrame: Frame | undefined = tickFrame;
          reviewMemoryIfDue(reviewLedger.all(), new Date(), reviewPath, { frame: reviewFrame });
        } catch (error) {
          console.error('[attentiond] memory review failed: ' + (error as Error).message);
        }
      }
    } catch (error) {
      tickFailure = error instanceof Error ? error.message : String(error);
      console.error('[attentiond] tick failed: ' + tickFailure);
    } finally {
      try {
        writeHeartbeat({
          lastTickAt: new Date().toISOString(),
          ...(tickFailure !== undefined ? { lastTickError: tickFailure, lastTickErrorAt: new Date().toISOString() } : { lastTickError: null }),
        });
      } catch {}
      ticking = false;
    }
  }

  const handle = await startHookServer({
    token: opts.token,
    port: opts.port,
    onClaude: (payload, signal) => handleHook('claude', payload, signal),
    onDsh: async (payload) => { await handleHook('dsh', payload); },
    onDshApproval: (payload, signal) => handleDshApproval(payload, signal),
    onDshApprovalAck: (payload) => settleDshApprovalAck(payload),
    onDshQuestionAck: (payload) => settleDshQuestionAck(payload),
    onDshQuestion: (payload, signal) => handleDshQuestion(payload, signal),
    onDshReplyNext: () => {
      if (!isSourceEnabled('dsh', opts.sourcesPath)) return { jobs: [] };
      return { jobs: nextDshReplyJobs(new Ledger(opts.ledgerPath), { excludeSessionIds: opts.config.excludeSessionIds }) };
    },
    onDshReplyAck: (payload) => applyDshReplyAck(new Ledger(opts.ledgerPath), payload),
  });

  const ui = opts.uiPort === undefined
    ? undefined
    : await startUiServer({ port: opts.uiPort, ledgerPath: opts.ledgerPath, framePath: opts.framePath, ...(opts.sourcesPath ? { sourcesPath: opts.sourcesPath } : {}), ...(opts.policiesPath ? { policiesPath: opts.policiesPath } : {}), heartbeatPath, dshApprovalBroker: dshApprovals, claudeReplyRunner, codexReplyRunner, codexIntegrationStatus: () => codexAttacher!.status() });

  const timer = setInterval(() => { void tick(); }, opts.tickIntervalMs ?? Math.max(5, opts.config.intervalSeconds) * 1000);
  void schedulePendingDrain();
  void tick();

  return {
    handle,
    ui,
    close: async () => {
      closing = true;
      clearInterval(timer);
      codexAttachmentActive = false;
      try { codexReplyRunner?.close(); } catch { /* best effort */ }
      await codexAttacher?.stop();
      await codexApprovals.shutdown();
      await codexQuestions.shutdown();
      writeHeartbeat({ running: false, stoppedAt: new Date().toISOString() });
      for (const id of dshApprovals.pendingIds()) dshApprovals.cancel(id);
      pendingClaudeQuestionAnswers.clear();
      await handle.close();
      await ui?.close();
      await claudeReplyRunner.close();
    },
  };
}
