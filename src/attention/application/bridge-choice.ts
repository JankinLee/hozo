import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { AttentionRequest, Form, Frame, LedgerEvent, ResolutionRecord } from '../core/types.js';
import type { Ledger } from '../infrastructure/ledger.js';
import { archivedRequestIds } from '../core/archive.js';
import { canDeliver, isDeliveryForm } from '../core/budget.js';
import { defaultActForm } from '../core/delivery-window.js';
import { buildSurfaceContext, classifySurfaceUnit } from '../core/surface-state.js';
import { loadSources, sourceReplyPathError, type SourceConfig, type SourcesFile } from '../infrastructure/sources.js';
import type { PendingChoiceView } from '../adapters/approval-bridge.js';
import { decisionChoicesFor, latestJudgeFor, type DecisionChoice, type DecisionChoiceOrigin } from './decision-choices.js';

/** Stable capability / answer-schema identifiers for the Source Bridge explicit-choice channel. */
export const BRIDGE_CHOICE_CAPABILITY = 'bridge.choice';
export const BRIDGE_CHOICE_ANSWER_SCHEMA = 'hozo.bridgeChoice.v1';

/** One append-only answer line written for the requesting agent to read. */
export interface BridgeChoiceAnswer {
  schema: typeof BRIDGE_CHOICE_ANSWER_SCHEMA;
  answerId: string;
  requestId: string;
  source: string;
  /** Generic source key (for Source Bridge, the attentionId). */
  sourceKey?: string;
  optionId: string;
  label: string;
  /** Where the choice came from: source-supplied options or A_hozo M10 paths. */
  optionSource?: DecisionChoiceOrigin;
  description?: string;
  recommended?: boolean;
  decidedAt: string;
}

export interface BridgeChoiceOk {
  ok: true;
  capability: typeof BRIDGE_CHOICE_CAPABILITY;
  requestId: string;
  verb: string;
  label: string;
  idempotent?: boolean;
  written?: boolean;
  resolutionId: string;
  answer: BridgeChoiceAnswer;
}

export interface BridgeChoiceError {
  ok: false;
  status: number;
  code: string;
  error: string;
}

export type BridgeChoiceResult = BridgeChoiceOk | BridgeChoiceError;

function fail(status: number, code: string, error: string): BridgeChoiceError {
  return { ok: false, status, code, error };
}

interface ReplyTarget {
  source: SourceConfig;
  replyPath: string;
}

/** Built-in or explicitly read-only sources never gain the generic explicit-choice channel. */
const NON_CHOICE_SOURCES = new Set(['claude', 'codex', 'dsh', 'agentos']);

function supportsBridgeChoice(sourceId: string, src: SourceConfig | undefined): boolean {
  return !NON_CHOICE_SOURCES.has(sourceId) && !!src?.adapter && !!src?.reply;
}

function replyTargetFor(sources: SourcesFile, sourceId: string): { ok: true; target: ReplyTarget } | { ok: false; error: string } {
  const src = sources.sources[sourceId];
  if (!src) return { ok: false, error: 'source is not configured' };
  if (!src.enabled) return { ok: false, error: 'source is disabled' };
  if (!supportsBridgeChoice(sourceId, src)) return { ok: false, error: 'source has no local reply channel' };
  const problem = sourceReplyPathError(sources, sourceId);
  if (problem) return { ok: false, error: problem };
  return { ok: true, target: { source: src, replyPath: resolve(src.reply!.path) } };
}

/**
 * Whether a request belongs to a generic source that has a reply channel configured. Built-in or
 * explicitly read-only sources (Claude/Codex/DSH/AgentOS) never qualify even with a stray reply key.
 */
export function isBridgeChoiceSource(request: AttentionRequest | undefined, sourcesPath?: string): boolean {
  if (!request) return false;
  try {
    const src = loadSources(sourcesPath).sources[request.source];
    return supportsBridgeChoice(request.source, src);
  } catch {
    return false;
  }
}

function latestRequestById(events: LedgerEvent[]): Map<string, AttentionRequest> {
  const out = new Map<string, AttentionRequest>();
  for (const e of events) if (e.kind === 'request_received') out.set(e.request.id, e.request);
  return out;
}

function locallyClosed(events: LedgerEvent[], requestId: string): boolean {
  let closed = false;
  for (const e of events) {
    if (e.kind === 'acted' || e.kind === 'ignore') {
      if (e.requestId === requestId) closed = true;
    } else if (e.kind === 'resurface' && e.requestId === requestId) {
      closed = false;
    }
  }
  return closed;
}

function bridgeChoiceResolutions(events: LedgerEvent[], requestId: string): ResolutionRecord[] {
  const out: ResolutionRecord[] = [];
  for (const e of events) {
    if (e.kind === 'resolution' && e.resolution.requestId === requestId && e.resolution.capability === BRIDGE_CHOICE_CAPABILITY) out.push(e.resolution);
  }
  return out;
}

function latestAllocation(events: LedgerEvent[], requestId: string) {
  let latest: Extract<LedgerEvent, { kind: 'allocation' }>['allocation'] | undefined;
  for (const e of events) {
    if (e.kind !== 'allocation') continue;
    if (!e.allocation.requestIds.includes(requestId)) continue;
    if (!latest || (e.allocation.revision ?? 1) >= (latest.revision ?? 1)) latest = e.allocation;
  }
  return latest;
}

function deliveredForm(events: LedgerEvent[], requestId: string): Form | undefined {
  let form: Form | undefined;
  for (const e of events) {
    if (e.kind === 'delivery' && e.requestId === requestId) form = e.form;
  }
  return form;
}

/**
 * Derive choice views for open generic-source requests. Callers decide whether the request is
 * currently due; this function only checks the source configuration and request lifecycle.
 */
export function bridgeChoiceViewMap(ledger: Ledger, sourcesPath?: string): Map<string, PendingChoiceView> {
  const events = ledger.all();
  let sources: SourcesFile;
  try { sources = loadSources(sourcesPath); } catch { return new Map(); }
  const archived = archivedRequestIds(events);
  const blocked = new Set(archived);
  for (const [id] of latestRequestById(events)) {
    if (locallyClosed(events, id)) blocked.add(id);
    if (bridgeChoiceResolutions(events, id).some(r => r.status === 'submitted' || r.status === 'succeeded')) blocked.add(id);
  }
  const views = new Map<string, PendingChoiceView>();
  for (const [id, request] of latestRequestById(events)) {
    if (blocked.has(id)) continue;
    const allocation = latestAllocation(events, id);
    if (!allocation || allocation.disposition !== 'accept') continue;
    const src = sources.sources[request.source];
    if (!src || !src.enabled || !supportsBridgeChoice(request.source, src)) continue;
    if (!replyTargetFor(sources, request.source).ok) continue;
    const choiceSet = decisionChoicesFor(request, latestJudgeFor(events, id));
    if (!choiceSet) continue;
    views.set(id, {
      capability: BRIDGE_CHOICE_CAPABILITY,
      origin: choiceSet.origin,
      options: choiceSet.options.map(o => ({
        verb: o.id,
        label: o.label,
        ...(o.description ? { description: o.description } : {}),
        ...(o.recommended !== undefined ? { recommended: o.recommended } : {}),
      })),
    });
  }
  return views;
}

interface AnswerFileState {
  matching?: BridgeChoiceAnswer;
  conflict?: BridgeChoiceAnswer;
}

function readAnswerFile(replyPath: string, requestId: string): AnswerFileState {
  if (!existsSync(replyPath)) return {};
  const raw = readFileSync(replyPath, 'utf8');
  let matching: BridgeChoiceAnswer | undefined;
  let conflict: BridgeChoiceAnswer | undefined;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let item: Record<string, unknown>;
    try { item = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (!item || item.schema !== BRIDGE_CHOICE_ANSWER_SCHEMA || item.requestId !== requestId) continue;
    const answer: BridgeChoiceAnswer = {
      schema: BRIDGE_CHOICE_ANSWER_SCHEMA,
      answerId: String(item.answerId ?? ''),
      requestId,
      source: String(item.source ?? ''),
      ...(typeof item.sourceKey === 'string' && item.sourceKey ? { sourceKey: item.sourceKey } : {}),
      optionId: String(item.optionId ?? ''),
      label: String(item.label ?? ''),
      ...(item.optionSource === 'source' || item.optionSource === 'hozo.m10' ? { optionSource: item.optionSource } : {}),
      ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      ...(typeof item.recommended === 'boolean' ? { recommended: item.recommended } : {}),
      decidedAt: String(item.decidedAt ?? ''),
    };
    if (!matching) matching = answer;
    else if (answer.optionId !== matching.optionId) conflict = answer;
  }
  return { ...(matching ? { matching } : {}), ...(conflict ? { conflict } : {}) };
}

function appendJsonl(filePath: string, line: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const separator = existsSync(filePath) && statSync(filePath).size > 0 ? (() => {
    const size = statSync(filePath).size;
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(1);
      readSync(fd, buf, 0, 1, size - 1);
      return buf[0] === 0x0a ? '' : '\n';
    } finally { closeSync(fd); }
  })() : '';
  appendFileSync(filePath, separator + JSON.stringify(line) + '\n', 'utf8');
}

function answerIdFor(requestId: string, optionId: string): string {
  return 'bridge-answer-' + createHash('sha256').update(requestId + '\n' + optionId).digest('hex').slice(0, 24);
}

/**
 * Resolve one explicit Owner choice for a generic source request. Order is fail-closed:
 * validate -> due/budget gate -> append the answer line -> append delivery/resolution/acted as one
 * ledger batch. A retry with the same option is idempotent and repairs missing ledger records from
 * the existing answer line. No source receipt is created; "submitted" means written to the local
 * reply file, unconfirmed.
 */
export function resolveBridgeChoice(args: {
  ledger: Ledger;
  sourcesPath?: string;
  requestId: string;
  verb: string;
  now?: Date;
  /** Frame used for the due check and the same budget gate as ordinary local handling. */
  frame: Frame;
  /** Form selected by the caller from the current surface item (matches /api/act). */
  deliveryForm?: Form;
  /** Explicit Owner override after canDeliver reports budget exhaustion. */
  override?: boolean;
}): BridgeChoiceResult {
  const { ledger, sourcesPath, requestId } = args;
  const verb = typeof args.verb === 'string' ? args.verb.trim() : '';
  if (!requestId) return fail(400, 'request_required', 'requestId required');
  const events = ledger.all();
  const request = latestRequestById(events).get(requestId);
  if (!request) return fail(404, 'request_not_found', 'request not found');
  let sources: SourcesFile;
  try { sources = loadSources(sourcesPath); } catch { return fail(404, 'reply_channel_not_configured', 'source has no local reply channel'); }
  const src = sources.sources[request.source];
  if (!src || !supportsBridgeChoice(request.source, src)) return fail(404, 'reply_channel_not_configured', 'source has no local reply channel');
  const target = replyTargetFor(sources, request.source);
  if (!target.ok) return fail(409, 'reply_channel_unavailable', target.error);
  if (!verb) return fail(400, 'verb_required', 'choice is required');
  if (archivedRequestIds(events).has(requestId)) return fail(409, 'archived', 'request is archived');
  const allocation = latestAllocation(events, requestId);
  if (!allocation || allocation.disposition !== 'accept') return fail(409, 'not_allocated', 'request has no active allocation');

  const resolutions = bridgeChoiceResolutions(events, requestId);
  const latestResolution = resolutions[resolutions.length - 1];
  let fileState: AnswerFileState;
  try { fileState = readAnswerFile(target.target.replyPath, requestId); } catch {
    return fail(409, 'reply_file_unreadable', 'could not read the local reply file');
  }
  const now = args.now ?? new Date();
  const decidedAt = now.toISOString();

  const judge = latestJudgeFor(events, requestId);
  const choiceSet = decisionChoicesFor(request, judge);
  let origin: DecisionChoiceOrigin = choiceSet?.origin ?? 'source';
  let option: DecisionChoice | undefined = choiceSet?.options.find(o => o.id === verb);
  const existingAnswer = fileState.matching;
  if (!option) {
    // An idempotent retry / repair may carry a previously offered id even if a later Judge
    // replaced the M10 paths. Only an already-recorded or already-written choice can use that
    // stale id; a fresh stale click fails closed.
    const priorResolution = latestResolution && (latestResolution.status === 'submitted' || latestResolution.status === 'succeeded')
      ? latestResolution : undefined;
    if (priorResolution && priorResolution.verb === verb) {
      option = {
        id: verb,
        label: priorResolution.verbLabel ?? existingAnswer?.label ?? verb,
        ...(existingAnswer?.description ? { description: existingAnswer.description } : {}),
        ...(existingAnswer?.recommended !== undefined ? { recommended: existingAnswer.recommended } : {}),
      };
      origin = existingAnswer?.optionSource ?? (verb.startsWith('hozo-m10-') ? 'hozo.m10' : 'source');
    } else if (existingAnswer && existingAnswer.optionId === verb) {
      option = {
        id: verb,
        label: existingAnswer.label || verb,
        ...(existingAnswer.description ? { description: existingAnswer.description } : {}),
        ...(existingAnswer.recommended !== undefined ? { recommended: existingAnswer.recommended } : {}),
      };
      origin = existingAnswer.optionSource ?? (verb.startsWith('hozo-m10-') ? 'hozo.m10' : 'source');
    }
  }
  if (!option) return fail(400, 'invalid_choice', 'choice is not one of this request\'s currently offered options');

  const baseAnswer = (chosen: DecisionChoice, answerId?: string): BridgeChoiceAnswer => ({
    schema: BRIDGE_CHOICE_ANSWER_SCHEMA,
    answerId: answerId || answerIdFor(requestId, chosen.id),
    requestId,
    source: request.source,
    ...(typeof request.sourceRef?.dispatchId === 'string' && request.sourceRef.dispatchId ? { sourceKey: String(request.sourceRef.dispatchId) } : {}),
    optionId: chosen.id,
    label: chosen.label,
    optionSource: origin,
    ...(chosen.description ? { description: chosen.description } : {}),
    ...(chosen.recommended !== undefined ? { recommended: chosen.recommended } : {}),
    decidedAt,
  });

  // A different recorded answer is always a conflict; never silently overwrite it.
  if (latestResolution && (latestResolution.status === 'submitted' || latestResolution.status === 'succeeded') && latestResolution.verb !== option.id) {
    return fail(409, 'already_answered', 'a different choice was already recorded for this request');
  }
  if (fileState.conflict) return fail(409, 'already_answered', 'the reply file already contains a different choice for this request');
  if (fileState.matching && fileState.matching.optionId !== option.id) {
    return fail(409, 'already_answered', 'the reply file already contains a different choice for this request');
  }
  if (locallyClosed(events, requestId) && !(latestResolution && (latestResolution.status === 'submitted' || latestResolution.status === 'succeeded'))) {
    return fail(409, 'already_handled', 'request was already handled locally');
  }

  const alreadyRecorded = !!latestResolution && (latestResolution.status === 'submitted' || latestResolution.status === 'succeeded');
  // A fresh choice is only writable while the request is actually due. Retries / answer-file repair
  // skip this because the card may already be closed by the recorded choice.
  if (!alreadyRecorded && !fileState.matching) {
    const surface = buildSurfaceContext(events, args.frame, now);
    const cls = classifySurfaceUnit({ id: requestId, allocation, request }, surface);
    if (cls.bucket !== 'focus' && cls.bucket !== 'glance') return fail(409, 'not_due', 'request is not currently due');
  }

  if (args.deliveryForm !== undefined && !isDeliveryForm(args.deliveryForm)) {
    return fail(400, 'invalid_delivery_form', 'invalid delivery form');
  }
  const existingDelivery = deliveredForm(events, requestId);
  const hasDelivery = existingDelivery !== undefined;
  const plannedForm = existingDelivery ?? args.deliveryForm ?? defaultActForm(allocation);
  let budgetOverride = false;
  if (!hasDelivery) {
    const check = canDeliver(events, args.frame, plannedForm, now, allocation.bucket);
    if (!check.ok && args.override !== true) {
      try {
        ledger.append({ kind: 'delivery_blocked', at: decidedAt, requestId, form: plannedForm, reason: check.reason ?? 'budget', spend: check.spend });
      } catch {}
      return fail(409, 'budget_exhausted', check.reason ?? 'budget exhausted');
    }
    budgetOverride = !check.ok;
  }

  const answer = fileState.matching ?? baseAnswer(option);
  let written = false;
  if (!fileState.matching) {
    try {
      appendJsonl(target.target.replyPath, answer);
      written = true;
    } catch {
      return fail(500, 'reply_write_failed', 'could not write the local reply file; nothing was recorded');
    }
  }

  const ledgerEvents: LedgerEvent[] = [];
  if (!hasDelivery) {
    ledgerEvents.push({ kind: 'delivery', at: decidedAt, requestId, form: plannedForm, ...(budgetOverride ? { override: true } : {}) });
  }
  let resolutionId = latestResolution?.id ?? '';
  if (!alreadyRecorded) {
    const attempt = resolutions.length + 1;
    const resolution: ResolutionRecord = {
      id: 'res_' + randomUUID(),
      requestId,
      verb: option.id,
      verbLabel: option.label,
      by: 'user',
      capability: BRIDGE_CHOICE_CAPABILITY,
      status: 'submitted',
      attempt,
      // Same audit-correlation label shape as native source actions; this local outbox is not a
      // native source action, so it does not import the descriptive source-action contract.
      idempotencyKey: requestId + ':' + BRIDGE_CHOICE_CAPABILITY + ':' + attempt,
      at: answer.decidedAt,
    };
    ledgerEvents.push({ kind: 'resolution', at: decidedAt, resolution });
    resolutionId = resolution.id;
  }
  if (!locallyClosed(events, requestId)) {
    ledgerEvents.push({ kind: 'acted', at: decidedAt, requestId, form: plannedForm, ...(budgetOverride ? { override: true } : {}) });
  }
  if (ledgerEvents.length > 0) {
    try {
      ledger.appendAll(ledgerEvents);
    } catch {
      return fail(500, 'ledger_write_failed', 'choice was written to the local reply file but the ledger records could not be saved; retry to repair');
    }
  }
  return {
    ok: true,
    capability: BRIDGE_CHOICE_CAPABILITY,
    requestId,
    verb: option.id,
    label: option.label,
    idempotent: alreadyRecorded && !written,
    written,
    resolutionId,
    answer,
  };
}
