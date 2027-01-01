import { createHash } from 'node:crypto';
import { bm25Rank } from '../../memory/search.js';
import { route } from '../core/router.js';
import { describeDecision } from '../core/decision-sufficiency.js';
import { detectEscapes, type EscapeHit } from '../core/escape.js';
import { bucketOf, computeSpend, type SpendState } from '../core/budget.js';
import { ATTN_UNAVAILABLE_REASON, BOOTSTRAP_FRAME_REASON } from '../core/model-readiness.js';
import { isBootstrapFrame } from './bootstrap.js';
import { applyCutJLearning, applyWindowLearning } from './learning.js';
import { inferPolicyRef } from './policy.js';
import { EMPTY_AUTONOMY_CALIBRATION, type Allocation, type AttentionRequest, type AutonomyCalibration, type Frame, type JudgeSnapshot, type LedgerEvent } from '../core/types.js';
import { calibrationHolds, deriveMemories, recallForRequest, renderCalibrationNotes, renderMemoryEvidence, type CalibrationHold, type RecalledMemory } from './autonomy-memory.js';
import { loadMemoryIndexBlock } from './file-memory.js';
import type { Ledger } from '../infrastructure/ledger.js';
import { requestSnapshots } from '../core/archive.js';

export type CalibrationMode = 'off' | 'observe' | 'hold';

export function calibrationMode(env: NodeJS.ProcessEnv = process.env): CalibrationMode {
  const raw = (env.HOZO_AUTONOMY_CALIBRATION ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === 'observe' || raw === 'hold') return raw;
  // 2026-12-17 owner decision: user actions adjust autonomy by default. Calibration only tightens
  // capability holds (never raises a level); set HOZO_AUTONOMY_CALIBRATION=observe|off to opt out.
  return 'hold';
}

export function memoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.HOZO_ATTENTION_MEMORY ?? '').trim().toLowerCase();
  return !(raw === '0' || raw === 'off' || raw === 'false');
}

export function effectiveRequest(request: AttentionRequest, judged?: JudgeSnapshot): AttentionRequest {
  if (!judged) return request;
  return {
    ...request,
    class: judged.class,
    priority: judged.priority,
    kind: judged.kind ?? request.kind,
  };
}

function priorRequestRefs(request: AttentionRequest, events: LedgerEvent[], limit = 3): string[] {
  const current = new Set<string>([request.id]);
  for (const event of events) {
    if (event.kind === 'allocation' && event.allocation.requestIds.includes(request.id)) {
      for (const id of event.allocation.requestIds) current.add(id);
    }
  }
  const allocated = new Set<string>();
  for (const event of events) if (event.kind === 'allocation') for (const id of event.allocation.requestIds) allocated.add(id);
  const received = [...requestSnapshots(events).values()]
    .filter(request => allocated.has(request.id) && !current.has(request.id))
    .map(request => ({ request }));
  if (received.length === 0) return [];
  const ranked = bm25Rank(received, request.summary ?? '', e => e.request.summary ?? '', limit);
  const refs: string[] = [];
  for (const hit of ranked) {
    const id = hit.entry.request.id;
    if (!refs.includes(id)) refs.push(id);
    if (refs.length >= limit) break;
  }
  return refs;
}

export interface AutonomyContext {
  recalled: RecalledMemory[];
  evidenceBlock: string;
  calibration: AutonomyCalibration;
  memoryIds: string[];
  holds: CalibrationHold[];
}

export function resolveAutonomyContext(input: {
  request: AttentionRequest;
  events: LedgerEvent[];
  now: Date;
  frame?: Frame;
  env?: NodeJS.ProcessEnv;
  /** Ledger path; when set, MEMORY.md beside the ledger is loaded as authoritative file memory. */
  ledgerPath?: string;
}): AutonomyContext {
  const env = input.env ?? process.env;
  const empty: AutonomyContext = { recalled: [], evidenceBlock: '', calibration: EMPTY_AUTONOMY_CALIBRATION, memoryIds: [], holds: [] };
  if (!memoryEnabled(env)) return empty;
  const memories = deriveMemories(input.events, input.now);
  const recalled = recallForRequest({ request: input.request, events: input.events, memories, now: input.now, frame: input.frame });
  const holds = calibrationHolds({ request: input.request, memories, now: input.now });
  const holdMode = calibrationMode(env) === 'hold';
  const notes = holdMode ? renderCalibrationNotes(holds) : '';
  const notesText = notes.length > 280 ? notes.slice(0, 279) + '…' : notes;
  const file = input.ledgerPath ? loadMemoryIndexBlock(input.ledgerPath, 320) : undefined;
  const fileText = file?.block ?? '';
  const room = Math.max(0, 600 - (notesText ? notesText.length + 2 : 0) - (fileText ? fileText.length + 2 : 0));
  const evidence = renderMemoryEvidence(recalled, room);
  let block = [fileText, evidence, notesText].filter(Boolean).join('\n\n');
  if (block.length > 600) block = block.slice(0, 599) + '…';
  const memoryIds = [...new Set([
    ...(file?.memoryIds ?? []),
    ...recalled.map(m => m.id),
    ...(holdMode ? holds.map(hold => hold.memoryId) : []),
  ])];
  const calibration: AutonomyCalibration = {
    held: holds.map(hold => ({ capability: hold.capability, memoryId: hold.memoryId, reason: hold.reason })),
  };
  return { recalled, evidenceBlock: block, calibration, memoryIds, holds };
}

export interface DecideAllocationResult {
  request: AttentionRequest;
  allocation: Allocation;
  escapes: EscapeHit[];
  calibrationHolds: CalibrationHold[];
}

export function decideAllocation(input: {
  request: AttentionRequest;
  frame: Frame;
  events: LedgerEvent[];
  judged?: JudgeSnapshot;
  now?: Date;
  revision?: number;
  spend?: SpendState;
  env?: NodeJS.ProcessEnv;
  /** When false (Judge/Prepare not both usable), bypass all A_attn rule routing/capabilities. */
  modelReady?: boolean;
}): DecideAllocationResult {
  const env = input.env ?? process.env;
  const now = input.now ?? new Date();
  const bootstrapFrame = isBootstrapFrame(input.frame);
  if (input.modelReady === false || bootstrapFrame) {
    // No A_attn capability (and no deterministic routing/cuts) is offered without both LLM stages.
    // Present the request conservatively to the human: accept / now / surfaced, with no autonomy audit.
    const request = input.request;
    return {
      request,
      allocation: {
        requestIds: [request.id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now',
        priority: request.priority, visibility: 'surfaced', mergedFrom: [], priorRefs: [], bucket: bucketOf(request),
        revision: input.revision ?? 1, decidedAt: now.toISOString(),
        reason: bootstrapFrame ? BOOTSTRAP_FRAME_REASON : ATTN_UNAVAILABLE_REASON,
      },
      escapes: [],
      calibrationHolds: [],
    };
  }
  const effective = effectiveRequest(input.request, input.judged);
  const mode = calibrationMode(env);
  const hasMemory = memoryEnabled(env) && mode !== 'off';
  const context: AutonomyContext = hasMemory
    ? resolveAutonomyContext({ request: effective, events: input.events, now, frame: input.frame, env })
    : { recalled: [], evidenceBlock: '', calibration: EMPTY_AUTONOMY_CALIBRATION, memoryIds: [], holds: [] };
  const calibration: AutonomyCalibration = mode === 'hold' ? context.calibration : EMPTY_AUTONOMY_CALIBRATION;
  const spend = input.spend ?? computeSpend(input.events, input.frame, now);
  const allocation = route(effective, input.frame, now, spend, input.judged, calibration);
  const decisionInfo = describeDecision(input.judged);
  if (decisionInfo) allocation.decision = decisionInfo;
  const escapes = detectEscapes(effective, input.frame);
  applyWindowLearning(allocation, input.events, effective.source, effective);
  if (!allocation.learningOptimizationId) applyCutJLearning(allocation, input.events, effective.source, effective);
  allocation.priorRefs = priorRequestRefs(effective, input.events, 3);
  if (input.judged) allocation.v = input.judged.v;
  if (input.revision !== undefined) allocation.revision = input.revision;
  const policyRef = inferPolicyRef(effective, allocation, input.frame);
  if (policyRef) allocation.policyRef = policyRef;
  // calibration.held only carries holds that actually took effect (route/escape set it when they withhold an otherwise-allowed capability).
  // In observe mode no hold is applied, but for the would-hold audit we probe with calibration and record only effective would-holds.
  if (mode === 'observe' && context.holds.length > 0) {
    const probe = route(effective, input.frame, now, spend, input.judged, context.calibration);
    const capability = probe.autonomy?.capability;
    if (capability && probe.autonomy?.allowed === false && allocation.autonomy?.allowed === true) {
      const memoryIds = context.holds.filter(hold => hold.capability === capability).map(hold => hold.memoryId);
      if (memoryIds.length > 0) allocation.calibration = { held: [capability], memoryIds };
    }
  }
  return { request: effective, allocation, escapes, calibrationHolds: context.holds };
}

/** Ledger state that can change an allocation/prepared decision. memory_exposure is a guard input only (self-written prompt exposure) and memory_op is tool audit; neither is allocation state. */
export function semanticLedgerFingerprint(events: LedgerEvent[]): string {
  const semantic = events.filter(event => event.kind !== 'memory_exposure' && event.kind !== 'memory_op');
  return semantic.length + ':' + createHash('sha1').update(JSON.stringify(semantic)).digest('hex');
}

/** calibration_hold audit events for an allocation (included in the same ledger batch as the allocation). */
export function allocationCalibrationEvents(allocation: Allocation, at: string, env: NodeJS.ProcessEnv = process.env): Array<Extract<LedgerEvent, { kind: 'calibration_hold' }>> {
  const mode = calibrationMode(env);
  if (mode === 'off') return [];
  const held = allocation.calibration?.held ?? [];
  if (held.length === 0) return [];
  const requestId = allocation.requestIds[0];
  if (!requestId) return [];
  const memoryIds = allocation.calibration?.memoryIds ?? [];
  const events: Array<Extract<LedgerEvent, { kind: 'calibration_hold' }>> = [];
  for (const capability of held) {
    events.push({
      kind: 'calibration_hold', at, requestId, capability, memoryIds,
      reason: mode === 'observe' ? 'observe: would hold (not applied)' : 'calibration hold (' + memoryIds.join(',') + ')',
    });
  }
  return events;
}

/** Write calibration_hold audit events next to the allocation writer (ingest / daemon commit / cli rejudge). */
export function appendAllocationWithCalibration(ledger: Ledger, allocation: Allocation, at: string, env: NodeJS.ProcessEnv = process.env): void {
  ledger.appendAll(allocationCalibrationEvents(allocation, at, env));
}

export function recordMemoryExposure(
  ledger: Ledger,
  requestId: string,
  stage: 'judge' | 'prepare' | 'recall',
  memoryIds: string[],
  now: Date = new Date(),
): void {
  const ids = [...new Set(memoryIds)].filter(Boolean);
  if (ids.length === 0) return;
  ledger.append({ kind: 'memory_exposure', at: now.toISOString(), requestId, stage, memoryIds: ids });
}
