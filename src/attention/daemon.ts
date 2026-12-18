import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { startHookServer, type HookApprovalResult, type HookQuestionResult, type HookServerHandle } from './hook-server.js';
import { startUiServer, type UiServerHandle } from './ui.js';
import { normalizeClaudeHook } from './integrations/claude.js';
import { normalizeDshApproval, normalizeDshEvent, normalizeDshQuestion } from './integrations/dsh.js';
import { DshApprovalBroker, type PendingQuestionItem } from './approval-bridge.js';
import { loadFrame } from './frame.js';
import { Ledger } from './ledger.js';
import { ingestRequest, type IngestResult } from './ingest.js';
import { prepareRequest, prepareWithModel } from './prepare.js';
import { autonomyAllows, autonomyAudit } from './core/autonomy.js';
import { findBoundedActGrant } from './core/bounded-act.js';
import { recoverAutonomyTransaction } from './autonomy-recovery.js';
import { repairLegacyOutcomeAllocations } from './outcome-repair.js';
import { appendAllocationWithCalibration, semanticLedgerFingerprint } from './autonomy-decision.js';
import { reviewMemoryIfDue } from './memory-review.js';
import { judgeRequest } from './judge.js';
import { reallocateWithJudge } from './reallocate.js';
import { pullSource } from './pull.js';
import { ensureFrame } from './bootstrap.js';
import { dueSentinels } from './sentinels.js';
import { attachDistinction } from './core/distinction.js';
import { isSourceEnabled, loadSources } from './sources.js';
import { attentionModelId, createAttentionModel } from '../model.js';
import { attentionModelReadiness } from './model-readiness.js';
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot, LedgerEvent, ResolutionAuthorization, ResolutionChoice, ResolutionRecord } from './core/types.js';
import { carryMergedAllocation, hasMergedMetadata } from './merge.js';
import { terminalStates } from './core/terminal-state.js';
import { applyDshReplyAck, applyDshReplyTurnEnd, nextDshReplyJobs, sweepDshReplyTimeouts } from './dsh-reply.js';
import { reconcileClaudeRepliesOnRestart, sweepClaudeReplyTimeouts } from './claude-reply.js';
import { createClaudeReplyRunner, type ClaudeReplyRunner } from './claude-reply-runner.js';
import {
  daemonConfigPath,
  framePath as defaultFramePath,
  heartbeatPath as defaultHeartbeatPath,
  hookRetryPath,
  sourcesStatePath,
  sourcesStatusPath,
} from './home.js';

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

/** A rule auto-absorbed outcome that is still eligible for (or needs) an LLM judge. */
function isAutoAbsorbedOutcome(allocation: Allocation): boolean {
  return allocation.disposition === 'absorb'
    && allocation.visibility === 'absorbed'
    && allocation.autonomy?.capability === 'low_risk_decide'
    && allocation.autonomy?.allowed === true
    && String(allocation.reason ?? '').split(' | ').some(part => part.trim() === 'outcome absorbed');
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
}

export interface AttentionDaemonHandle {
  handle: HookServerHandle;
  ui?: UiServerHandle;
  close: () => Promise<void>;
}

export async function startAttentionDaemon(opts: AttentionDaemonOptions): Promise<AttentionDaemonHandle> {
  ensureFrame(opts.framePath ?? defaultFramePath());
  try { recoverAutonomyTransaction(opts.framePath ?? defaultFramePath(), opts.ledgerPath); } catch {}
  // R16: never auto-retry a Claude reply from a previous daemon process; it may already have reached Claude.
  try { reconcileClaudeRepliesOnRestart(new Ledger(opts.ledgerPath), new Date()); } catch (error) { console.error('[attentiond] claude reply restart sweep failed: ' + (error as Error).message); }
  const claudeReplyRunner = opts.claudeReplyRunner ?? createClaudeReplyRunner({ ledgerPath: opts.ledgerPath });
  // Idempotent repair only when A_attn is actually available (Judge+Prepare ready); never act without A_attn.
  if (attentionModelReadiness().ready) {
    try { repairLegacyOutcomeAllocations(new Ledger(opts.ledgerPath), loadFrame(opts.framePath ?? defaultFramePath()), { apply: true }); } catch {}
  }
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

  const ingest = (request: AttentionRequest): Promise<IngestResult> =>
    queue.enqueue(async () => {
      const frame = loadFrame(opts.framePath);
      const ledger = new Ledger(opts.ledgerPath);
      return ingestRequest(request, frame, ledger);
    });

  async function upgradePrepared(result: IngestResult): Promise<void> {
    if (result.kind !== 'ingested') return;
    if (!opts.config.prepareLlm) return;
    if (!attentionModelReadiness().ready) return;
    if (result.allocation.disposition !== 'accept') return;
    let frame: Frame;
    try { frame = loadFrame(opts.framePath); } catch { return; }
    if (!autonomyAllows(frame, 'prepare_context')) return;
    const prepareModel = opts.prepareModel ?? createAttentionModel('prepare');
    if (!prepareModel) return;
    const prepareModelId = opts.prepareModel ? opts.prepareModelId : attentionModelId('prepare');
    try {
      // A burst merge (or another state change) may land while the model is generating. Re-read the
      // ledger before generating and again inside the queue; rebase once onto the latest merged
      // snapshot, and never append a prepared draft for a summary/allocation that is no longer current.
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!attentionModelReadiness().ready) return;
        const base = classifyUpgradeBase(new Ledger(opts.ledgerPath).all(), result.request, result.allocation);
        if (base.kind === 'diverged') return;
        const targetRequest = base.kind === 'merged' ? base.request : result.request;
        const targetAllocation = base.kind === 'merged' ? base.allocation : result.allocation;
        if (targetAllocation.disposition !== 'accept') return;
        const targetRevision = base.kind === 'merged' ? base.nextRevision : (result.allocation.revision ?? 1) + 1;
        const prepared = await prepareWithModel(targetRequest, targetAllocation, frame, prepareModel, prepareModelId, new Ledger(opts.ledgerPath));
        const outcome = await queue.enqueue(async () => {
          // Re-check after the model await: a revoke or a merge during the wait must stop a stale write.
          if (!attentionModelReadiness().ready) return 'done' as const;
          const latestFrame = loadFrame(opts.framePath);
          if (!autonomyAllows(latestFrame, 'prepare_context')) return 'done' as const;
          const ledger = new Ledger(opts.ledgerPath);
          const latest = classifyUpgradeBase(ledger.all(), result.request, result.allocation);
          if (latest.kind === 'diverged') return 'done' as const;
          const latestRequest = latest.kind === 'merged' ? latest.request : result.request;
          const latestRevision = latest.kind === 'merged' ? latest.nextRevision : (result.allocation.revision ?? 1) + 1;
          if (latestRevision !== targetRevision || latestRequest.summary !== targetRequest.summary || !sameEvidence(latestRequest.evidenceRefs, targetRequest.evidenceRefs)) return 'retry' as const;
          prepared.autonomy = autonomyAudit(latestFrame, 'prepare_context');
          ledger.append({ kind: 'prepared', at: prepared.createdAt, requestId: result.request.id, prepared });
          return 'done' as const;
        });
        if (outcome === 'done') return;
      }
    } catch (error) {
      console.error('[attentiond] prepare llm failed: ' + (error as Error).message);
    }
  }

  async function upgradeJudged(result: IngestResult): Promise<boolean> {
    if (result.kind !== 'ingested') return false;
    if (!attentionModelReadiness().ready) return false;
    // An accept can be upgraded by the LLM judge as before. A rule auto-absorbed outcome
    // (low_risk_decide, reason 'outcome absorbed') must also get the judge: the rule class is a
    // weak prior, and an owner-acceptance ask may otherwise be silently absorbed. outOfScope /
    // never boundaries and legacy absorptions are not judge candidates.
    const a = result.allocation;
    if (a.disposition !== 'accept' && !isAutoAbsorbedOutcome(a)) return false;
    if (!opts.config.judgeLlm) return false;
    const judgeModel = opts.judgeFn ? undefined : (opts.judgeModel ?? createAttentionModel('judge'));
    if (!opts.judgeFn && !judgeModel) return false;
    const judgeModelId = opts.judgeModel ? opts.judgeModelId : attentionModelId('judge');
    try {
      let frame = loadFrame(opts.framePath);
      const rawJudged = opts.judgeFn
        ? await opts.judgeFn(result.request, frame)
        : await judgeRequest(judgeModel, result.request, frame, judgeModelId, new Ledger(opts.ledgerPath));
      const judged = rawJudged;
      if (!attentionModelReadiness().ready) return false;
      // Revocation may happen while the judge call is in flight: re-read the Frame before reallocating.
      frame = loadFrame(opts.framePath);
      const canPrepare = autonomyAllows(frame, 'prepare_context');
      const now = new Date();
      const initialLedger = new Ledger(opts.ledgerPath);
      const initialBase = classifyUpgradeBase(initialLedger.all(), result.request, result.allocation);
      if (initialBase.kind === 'diverged') return true; // newer state (user action/repair/other judge) wins; never overwrite it
      const initialInput = initialBase.kind === 'merged' ? initialBase.request : result.request;
      const initialRevision = initialBase.kind === 'merged' ? initialBase.nextRevision : (result.allocation.revision ?? 1) + 1;
      const initial = reallocateWithJudge(initialInput, frame, judged, initialLedger, now, initialRevision, attentionModelReadiness().ready);
      const initialCarry = initialBase.kind === 'merged' ? initialBase.allocation : result.allocation;
      if (hasMergedMetadata(initialCarry)) initial.allocation = carryMergedAllocation(initial.allocation, initialCarry);
      const request = initial.request;
      const allocation = initial.allocation;
      const initialAllocationKey = JSON.stringify(allocation);
      const initialFrameKey = JSON.stringify(frame);
      const initialLedgerFingerprint = semanticLedgerFingerprint(initialLedger.all());
      let prepared: ReturnType<typeof prepareRequest> | undefined;
      if (canPrepare) {
        prepared = prepareRequest(request, allocation, frame);
        const freshPrepareModel = opts.prepareModel ?? createAttentionModel('prepare');
        if (freshPrepareModel && allocation.disposition === 'accept') {
          try {
            prepared = await prepareWithModel(request, allocation, frame, freshPrepareModel, opts.prepareModel ? opts.prepareModelId : attentionModelId('prepare'), new Ledger(opts.ledgerPath));
          } catch {
            // keep template fallback
          }
        }
      }

      await queue.enqueue(async () => {
        if (!attentionModelReadiness().ready) return;
        // Final commit revalidation: any await above (judge, prepare model) may have seen a revocation,
        // a burst/duplicate merge, or a user action. Re-read, rebase the same decision forward, or skip.
        const commitFrame = loadFrame(opts.framePath);
        const commitLedger = new Ledger(opts.ledgerPath);
        const commitBase = classifyUpgradeBase(commitLedger.all(), result.request, result.allocation);
        if (commitBase.kind === 'diverged') return; // never write a stale revision over newer state
        const commitInput = commitBase.kind === 'merged' ? commitBase.request : result.request;
        const commitRevision = commitBase.kind === 'merged' ? commitBase.nextRevision : (result.allocation.revision ?? 1) + 1;
        const commitLedgerFingerprint = semanticLedgerFingerprint(commitLedger.all());
        const commitFrameKey = JSON.stringify(commitFrame);
        const commit = reallocateWithJudge(commitInput, commitFrame, judged, commitLedger, now, commitRevision, attentionModelReadiness().ready);
        const commitCarry = commitBase.kind === 'merged' ? commitBase.allocation : result.allocation;
        if (hasMergedMetadata(commitCarry)) commit.allocation = carryMergedAllocation(commit.allocation, commitCarry);
        const commitRequest = commit.request;
        const commitAllocation = commit.allocation;
        const commitEscapes = commit.escapes;
        // attachDistinction mutates cutRef, so fingerprint the allocation before that.
        const commitAllocationKey = JSON.stringify(commitAllocation);
        const judgeRef = 'judge:' + commitRequest.id + ':' + now.toISOString();
        const commitDistinction = attachDistinction(commitRequest, commitFrame, commitAllocation, 'llm', { judge: judged, judgeRef });
        const canPrepareNow = autonomyAllows(commitFrame, 'prepare_context');
        let commitPrepared: ReturnType<typeof prepareRequest> | undefined;
        if (canPrepareNow) {
          commitPrepared = prepared && commitAllocationKey === initialAllocationKey
            && commitFrameKey === initialFrameKey && commitLedgerFingerprint === initialLedgerFingerprint
            ? prepared
            : prepareRequest(commitRequest, commitAllocation, commitFrame);
          commitPrepared.autonomy = autonomyAudit(commitFrame, 'prepare_context');
        }
        const ledger = new Ledger(opts.ledgerPath);
        ledger.append({ kind: 'judge', at: now.toISOString(), requestId: commitRequest.id, judged });
        ledger.append({ kind: 'allocation', at: commitAllocation.decidedAt, allocation: commitAllocation });
        appendAllocationWithCalibration(ledger, commitAllocation, commitAllocation.decidedAt);
        if (commitAllocation.policyRef) ledger.append({ kind: 'policy_hit', at: commitAllocation.decidedAt, policyId: commitAllocation.policyRef, requestId: commitRequest.id });
        ledger.append({ kind: 'escapes', at: commitAllocation.decidedAt, requestId: commitRequest.id, hits: commitEscapes });
        ledger.append({ kind: 'distinction', at: commitDistinction.at, distinction: commitDistinction });
        if (commitPrepared) ledger.append({ kind: 'prepared', at: commitPrepared.createdAt, requestId: commitRequest.id, prepared: commitPrepared });
      });
      return true;
    } catch (error) {
      console.error('[attentiond] judge failed: ' + (error as Error).message);
      void upgradePrepared(result);
      return false;
    }
  }

  const judgeLoops = new Map<string, { inFlight: boolean; pendingBurst: boolean; promise?: Promise<boolean> }>();

  function judgeConfigured(): boolean {
    return attentionModelReadiness().ready && opts.config.judgeLlm && (opts.judgeFn !== undefined || opts.judgeModel !== undefined || createAttentionModel('judge') != null);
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
          // Only accept (upgraded as before) or rule auto-absorbed outcomes need a judge.
          if (next.allocation.disposition !== 'accept' && !isAutoAbsorbedOutcome(next.allocation)) break;
          lastOk = await upgradeJudged(next);
          if (!state.pendingBurst) break;
          state.pendingBurst = false;
          const target = latestBurstJudgeTarget(anchorId);
          if (!target || !isAutoAbsorbedOutcome(target.allocation)) break;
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

  async function ingestAndUpgrade(request: AttentionRequest, options: { waitForJudge?: boolean; onJudgeResult?: (ok: boolean) => void } = {}): Promise<IngestResult> {
    const result = await ingest(request);
    if (result.kind === 'ingested') {
      if (judgeConfigured()) {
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

  function claudePermissionResponse(payload: Record<string, unknown>, verb: string): Record<string, unknown> | void {
    if (verb === 'allow_once') return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: payload.tool_input } } };
    if (verb === 'reject') return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Denied by Hozo' } } };
  }

  /** Claude PermissionRequest: ingest, show pending buttons via the shared approval broker, return the HTTP hook decision. */
  async function handleClaudePermission(payload: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown> | void> {
    if (!isSourceEnabled('claude', opts.sourcesPath)) return;
    if (isExcluded(payload, opts.config)) return;
    const request = normalizeClaudeHook(payload);
    if (!request) return;
    const lease = dshApprovals.open(request.id, 'claude.permission');
    if (!lease) return;
    const started = Date.now(); const deadline = started + 550_000;
    const timeout = setTimeout(() => lease.timeout(), 550_000); timeout.unref?.();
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
          idempotencyKey: request.id + ':failed:1', at: now, settledAt: now, error: message,
        } });
      } catch (error) {
        console.error('[attentiond] Claude permission failure record failed: ' + (error as Error).message);
      }
    };
    try {
      let judgeFailed = false;
      const ingestPromise = ingestAndUpgrade(request, { waitForJudge: true, onJudgeResult: (ok) => { if (!ok) judgeFailed = true; } }).then(async (result) => {
        if (result.kind !== 'ingested') {
          // A merged/duplicate id is not a new pending action: fail closed instead of waiting on a decision.
          ingestError = new Error('ingest did not create a new request (' + result.kind + ')');
          lease.cancel();
          return false;
        }
        if (!judgeFailed) {
          try {
            const frame = loadFrame(opts.framePath);
            const toolName = typeof request.sourceRef?.toolName === 'string' ? request.sourceRef.toolName : undefined;
            const latestAllocation = [...new Ledger(opts.ledgerPath).all()].reverse().find(e => e.kind === 'allocation' && e.allocation.requestIds.includes(request.id));
            const accepted = latestAllocation?.kind === 'allocation' && latestAllocation.allocation.disposition === 'accept';
            const bounded = accepted && attentionModelReadiness().ready ? findBoundedActGrant(frame, 'claude.permission', toolName) : undefined;
            if (bounded && (bounded.verb === 'allow_once' || bounded.verb === 'reject')) {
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
      const errorBeforeDecision = currentIngestError();
      if (errorBeforeDecision) {
        recordIngestFailure('ingest failed: ' + errorBeforeDecision.message);
        return;
      }
      if (decision.verb) {
        const remaining = Math.max(0, deadline - Date.now());
        let abortResolve: (() => void) | undefined;
        const aborted = new Promise<boolean>(resolve => { if (signal?.aborted) resolve(false); else if (signal) { abortResolve = () => resolve(false); signal.addEventListener('abort', abortResolve, { once: true }); } });
        const judgeSettled = await Promise.race([ingestPromise, new Promise<boolean>(resolve => { const t = setTimeout(() => resolve(false), remaining); t.unref?.(); }), aborted]);
        if (abortResolve) signal?.removeEventListener('abort', abortResolve);
        if (!judgeSettled) {
          const now = new Date().toISOString(); const cancelled = signal?.aborted === true;
          const errorDuringRace = currentIngestError();
          if (errorDuringRace) {
            const failed = { id: 'res_' + randomUUID(), requestId: request.id, verb: decision.verb, by: decision.by ?? 'user', capability: 'claude.permission', status: 'failed' as const, attempt: 1, idempotencyKey: request.id + ':' + decision.verb + ':1', at: now, settledAt: now, error: 'ingest failed before source decision delivery: ' + errorDuringRace.message };
            new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: now, resolution: failed as ResolutionRecord });
            return;
          }
          const late = { id: 'res_' + randomUUID(), requestId: request.id, verb: decision.verb, by: decision.by ?? 'user', capability: 'claude.permission', status: cancelled ? 'cancelled' as const : 'timeout' as const, attempt: 1, idempotencyKey: request.id + ':' + decision.verb + ':1', at: now, settledAt: now, error: cancelled ? 'client aborted before source decision delivery' : 'judge did not settle before the hook deadline' };
          new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: now, resolution: late as ResolutionRecord });
          return;
        }
        if (signal?.aborted) {
          const now = new Date().toISOString();
          const cancelled = { id: 'res_' + randomUUID(), requestId: request.id, verb: decision.verb, by: decision.by ?? 'user', capability: 'claude.permission', status: 'cancelled' as const, attempt: 1, idempotencyKey: request.id + ':' + decision.verb + ':1', at: now, settledAt: now, error: 'client aborted before source decision delivery' };
          new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: now, resolution: cancelled as ResolutionRecord });
          return;
        }
      }
      const now = new Date().toISOString();
      const resolution = (decision.verb
        ? { id: 'res_' + randomUUID(), requestId: request.id, verb: decision.verb, by: decision.by ?? 'user', capability: 'claude.permission', status: 'submitted' as const, attempt: 1, idempotencyKey: request.id + ':' + decision.verb + ':1', at: now, authorization: decision.authorization, receipt: { at: now, source: 'claude', outcome: decision.outcome, detail: 'claude PermissionRequest HTTP decision submitted; succeeded is recorded only after the hook response is written' } }
        : { id: 'res_' + randomUUID(), requestId: request.id, capability: 'claude.permission', status: decision.timedOut ? 'timeout' as const : decision.outcome === 'cancelled' ? 'cancelled' as const : 'unavailable' as const, attempt: 1, idempotencyKey: request.id + ':none:1', at: now, settledAt: now, error: decision.timedOut ? 'claude permission wait timed out' : 'claude permission cancelled or unavailable' }) as ResolutionRecord;
      new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: now, resolution });
      if (!decision.verb) return;
      const response = claudePermissionResponse(payload, decision.verb);
      if (response && (decision.outcome === 'allowed-once' || decision.outcome === 'rejected')) {
        (response as Record<string, unknown> & { __hozoAfterDelivered?: () => void }).__hozoAfterDelivered = () => {
          const settledAt = new Date().toISOString();
          const settled: ResolutionRecord = { ...resolution, status: 'succeeded', settledAt, receipt: resolution.receipt ? { ...resolution.receipt, at: settledAt } : resolution.receipt };
          new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: settledAt, resolution: settled });
        };
      }
      return response;
    } catch (error) {
      lease.cancel();
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function handleHook(kind: 'claude' | 'dsh', payload: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown> | void> {
    try {
      if (kind === 'claude' && payload.hook_event_name === 'PermissionRequest') return await handleClaudePermission(payload, signal);
      await processHook(kind, payload);
    } catch (error) {
      if (kind === 'claude' && payload.hook_event_name === 'PermissionRequest') {
        // Do not persist a raw PermissionRequest (tool_input may be secret) and never replay it without a live HTTP hook/broker.
        console.error('[attentiond] Claude permission failed (not spooled): ' + (error as Error).message);
        return;
      }
      spool(kind, payload);
      console.error('[attentiond] spooled ' + kind + ': ' + (error as Error).message);
    }
  }
  const dshApprovals = new DshApprovalBroker();
  const pendingApprovalAcks = new Map<string, { outcome: string; timer: NodeJS.Timeout; finish: () => void }>();
  const pendingQuestionAcks = new Map<string, { timer: NodeJS.Timeout; finish: () => void }>();

  /** DSH approval/request: ingest the request, hold the answerer until Hozo gets a user decision. */
  async function handleDshApproval(payload: Record<string, unknown>, signal: AbortSignal): Promise<HookApprovalResult> {
    if (!isSourceEnabled('dsh', opts.sourcesPath)) return { handled: false };
    if (isExcluded(payload, opts.config)) return { handled: false };
    const request = normalizeDshApproval(payload);
    if (!request) return { handled: false };
    const lease = dshApprovals.open(request.id);
    if (!lease) return { handled: false };
    const deadlineMs = request.deadline ? Date.parse(request.deadline) : NaN;
    // The server owns timeout: an explicit deadline timer marks timeout; a closed connection is only a cancel.
    const deadlineTimer = Number.isFinite(deadlineMs) ? setTimeout(() => lease.timeout(), Math.max(0, deadlineMs - Date.now())) : undefined;
    const onAbort = () => { lease.cancel(); };
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    const resolutionId = 'res_' + randomUUID();
    const record = (status: ResolutionRecord['status'], decision?: { verb?: string; outcome?: string; by?: 'user' | 'a_attn'; authorization?: ResolutionAuthorization }, error?: string): ResolutionRecord => {
      const now = new Date().toISOString();
      return {
        id: resolutionId, requestId: request.id, verb: decision?.verb, by: decision?.verb ? (decision.by ?? 'user') : undefined,
        capability: 'dsh.approval', status, attempt: 1,
        idempotencyKey: request.id + ':' + (decision?.verb ?? status) + ':1',
        at: now, settledAt: status === 'submitted' ? undefined : now,
        receipt: decision?.outcome ? { at: now, source: 'dsh', outcome: decision.outcome, detail: 'dsh approval/request answerer' } : undefined,
        authorization: decision?.authorization,
        error,
      };
    };
    try {
      let judgeFailed = false;
      const result = await ingestAndUpgrade(request, { waitForJudge: true, onJudgeResult: (ok) => { if (!ok) judgeFailed = true; } });
      if (result.kind !== 'ingested') {
        lease.cancel();
        return { handled: true, outcome: 'unavailable' };
      }
      // A3 bounded_act: after any judge upgrade has settled, use the latest allocation; only an accepted request can be acted on.
      // If a configured judge failed to settle, fail closed: never auto-answer from the pre-judge allocation.
      const latestAllocation = [...new Ledger(opts.ledgerPath).all()].reverse().find(e => e.kind === 'allocation' && e.allocation.requestIds.includes(request.id));
      const finalAllocation = latestAllocation?.kind === 'allocation' ? latestAllocation.allocation : result.allocation;
      if (!judgeFailed && finalAllocation.disposition === 'accept') {
        try {
          const frame = loadFrame(opts.framePath);
          const toolName = typeof request.sourceRef?.toolName === 'string' ? request.sourceRef.toolName : undefined;
          const bounded = attentionModelReadiness().ready ? findBoundedActGrant(frame, 'dsh.approval', toolName) : undefined;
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
      const decision = await lease.promise;
      const ledger = new Ledger(opts.ledgerPath);
      if (decision.verb) ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('submitted', decision) });
      const ok = decision.outcome === 'allowed-once' || decision.outcome === 'rejected';
      const status = ok ? 'succeeded' : decision.timedOut ? 'timeout' : decision.outcome === 'cancelled' ? 'cancelled' : 'unavailable';
      if (ok) {
        // The source must explicitly acknowledge the closed outcome before we may call it done.
        const timer = setTimeout(() => {
          if (!pendingApprovalAcks.delete(resolutionId)) return;
          try { new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('timeout', decision, 'source acknowledgement timeout') }); } catch {}
        }, 30_000);
        timer.unref?.();
        pendingApprovalAcks.set(resolutionId, { outcome: decision.outcome ?? '', timer, finish: () => {
          new Ledger(opts.ledgerPath).append({ kind: 'resolution', at: new Date().toISOString(), resolution: record('succeeded', decision) });
        } });
        return { handled: true, outcome: decision.outcome, resolutionId, ackUrl: '/hook/dsh/approval/ack' };
      }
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
    const pending = pendingApprovalAcks.get(id);
    if (!pending) return { ok: false, error: 'unknown or already settled resolution' };
    if (typeof payload.outcome !== 'string' || payload.outcome !== pending.outcome) return { ok: false, error: 'outcome required and must match' };
    clearTimeout(pending.timer);
    pendingApprovalAcks.delete(id);
    pending.finish();
    return { ok: true };
  }

  function settleDshQuestionAck(payload: Record<string, unknown>): { ok: boolean; error?: string } {
    const id = typeof payload.resolutionId === 'string' ? payload.resolutionId : '';
    const pending = pendingQuestionAcks.get(id);
    if (!pending) return { ok: false, error: 'unknown or already settled question resolution' };
    if (payload.outcome !== undefined && payload.outcome !== 'answered') return { ok: false, error: 'invalid outcome' };
    clearTimeout(pending.timer);
    pendingQuestionAcks.delete(id);
    pending.finish();
    return { ok: true };
  }

  /** E1 DSH user-questions/request: ingest, hold until Hozo has a complete answer batch. */
  async function handleDshQuestion(payload: Record<string, unknown>, signal: AbortSignal): Promise<HookQuestionResult> {
    if (!isSourceEnabled('dsh', opts.sourcesPath)) return { handled: false };
    if (isExcluded(payload, opts.config)) return { handled: false };
    const request = normalizeDshQuestion(payload);
    if (!request) return { handled: false };
    const questions = Array.isArray(request.sourceRef?.questions) ? request.sourceRef.questions as PendingQuestionItem[] : [];
    if (questions.length === 0) return { handled: false };
    const lease = dshApprovals.openQuestion(request.id, questions);
    if (!lease) return { handled: false };
    const deadlineMs = request.deadline ? Date.parse(request.deadline) : NaN;
    const deadlineTimer = Number.isFinite(deadlineMs) ? setTimeout(() => lease.timeout(), Math.max(0, deadlineMs - Date.now())) : undefined;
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
        idempotencyKey: request.id + ':' + (answered ? 'answer' : status) + ':1',
        at: now, settledAt: status === 'submitted' ? undefined : now,
        receipt: decision?.outcome ? { at: now, source: 'dsh', outcome: decision.outcome, detail: 'dsh user-questions/request answerer' } : undefined,
        error,
        ...(choice ? { choice } : {}),
      };
    };
    try {
      const result = await ingestAndUpgrade(request);
      if (result.kind !== 'ingested') {
        lease.cancel();
        return { handled: true, outcome: 'unavailable' };
      }
      // E1: questions are never auto-answered from actionGrants; the pending gate stays with the user.
      const decision = await lease.promise;
      const ledger = new Ledger(opts.ledgerPath);
      if (decision.outcome === 'answered' && decision.answers && !signal.aborted) {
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
        return {
          handled: true,
          outcome: 'answered',
          answers,
          resolutionId,
          ackUrl: '/hook/dsh/question/ack',
        };
      }
      const lateAnswer = decision.outcome === 'answered';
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
    if (!existsSync(spoolPath)) return;
    const lines = readFileSync(spoolPath, 'utf8').split('\n').filter(Boolean);
    if (lines.length === 0) return;
    const remaining: string[] = [];
    for (const line of lines) {
      try {
        const item = JSON.parse(line) as { kind: 'claude' | 'dsh'; payload: Record<string, unknown> };
        // Legacy pre-fix spool may contain raw PermissionRequest lines; a retry here has no live HTTP broker, so drop rather than create a ghost pending.
        if (item.kind === 'claude' && item.payload.hook_event_name === 'PermissionRequest') { console.error('[attentiond] dropped legacy Claude PermissionRequest retry (no live broker)'); continue; }
        await processHook(item.kind, item.payload);
      } catch {
        remaining.push(line);
      }
    }
    writeFileSync(spoolPath, remaining.length > 0 ? remaining.join('\n') + '\n' : '', 'utf8');
  }

  let ticking = false;
  async function tick(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      await drainRetry();
      try { sweepDshReplyTimeouts(new Ledger(opts.ledgerPath), Date.now()); } catch (error) { console.error('[attentiond] reply timeout sweep failed: ' + (error as Error).message); }
      try { sweepClaudeReplyTimeouts(new Ledger(opts.ledgerPath), Date.now()); } catch (error) { console.error('[attentiond] claude reply timeout sweep failed: ' + (error as Error).message); }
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
            await ingestAndUpgrade(request);
          }
          cursor[id] = result.cursor;
          saveCursor(cursor);
          sourceStatus[id] = { at: new Date().toISOString(), count: result.requests.length, warnings: result.warnings.length, error: null };
          for (const warning of result.warnings) console.error('[attentiond] ' + id + ': ' + warning);
        } catch (error) {
          sourceStatus[id] = { at: new Date().toISOString(), error: (error as Error).message };
          console.error('[attentiond] ' + id + ' failed: ' + (error as Error).message);
        }
      }
      saveSourceStatus(sourceStatus);
      // Sentinels / memory review are A_attn-driven choices: skip them entirely when Judge+Prepare not ready.
      if (attentionModelReadiness().ready) {
        const ledger = new Ledger(opts.ledgerPath);
        for (const request of dueSentinels(ledger.all(), new Date())) {
          try {
            await ingestAndUpgrade(request);
          } catch (error) {
            console.error('[attentiond] sentinel failed: ' + (error as Error).message);
          }
        }
        try {
          const reviewLedger = new Ledger(opts.ledgerPath);
          const reviewPath = join(dirname(opts.ledgerPath), 'workspace', 'state', 'memory', 'review.json');
          let reviewFrame: Frame | undefined;
          try { reviewFrame = loadFrame(opts.framePath); } catch {}
          reviewMemoryIfDue(reviewLedger.all(), new Date(), reviewPath, { frame: reviewFrame });
        } catch (error) {
          console.error('[attentiond] memory review failed: ' + (error as Error).message);
        }
      }
    } finally {
      writeHeartbeat({ lastTickAt: new Date().toISOString() });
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
    : await startUiServer({ port: opts.uiPort, ledgerPath: opts.ledgerPath, framePath: opts.framePath, heartbeatPath, dshApprovalBroker: dshApprovals, claudeReplyRunner });

  const timer = setInterval(() => { void tick(); }, Math.max(5, opts.config.intervalSeconds) * 1000);
  void tick();

  return {
    handle,
    ui,
    close: async () => {
      clearInterval(timer);
      writeHeartbeat({ running: false, stoppedAt: new Date().toISOString() });
      for (const id of dshApprovals.pendingIds()) dshApprovals.cancel(id);
      await handle.close();
      await ui?.close();
      await claudeReplyRunner.close();
    },
  };
}
