import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DshApprovalBroker, validateQuestionAnswers } from '../approval-bridge.js';
import { Ledger } from '../../infrastructure/ledger.js';
import { previewArchive, isSourceDecisionRequest } from '../../application/archive.js';
import { sweepSubmittedResolutions } from '../../application/resolution-receipts.js';
import { isCodexTerminalResolution } from '../../core/codex-approval-outcomes.js';
import type { AttentionRequest, LedgerEvent, ResolutionRecord } from '../../core/types.js';
import {
  CodexAppServerError,
  normalizeCodexServerNotification,
  normalizeCodexUserInputRequest,
  type CodexJsonRpcId,
  type CodexNormalizedEvent,
  type CodexUserInputAnswers,
  type CodexUserInputRequestEvent,
} from './codex-app-server.js';
import {
  CODEX_QUESTION_CAPABILITY,
  CODEX_QUESTION_OUTCOMES,
  CodexQuestionBridge,
  codexQuestionAdmission,
  codexQuestionAttentionRequest,
  codexQuestionRequestId,
  codexUserInputAnswers,
  type CodexQuestionBridgeOptions,
  type CodexQuestionDetachReason,
} from './codex-question.js';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function waitFor<T>(fn: () => T | undefined | false | null, what: string, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + what);
    await delay(2);
  }
}

function userInputRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    threadId: 'thread-1', turnId: 'turn-1', itemId: 'call_1', isBlocking: true, autoResolutionMs: null,
    questions: [
      {
        id: 'q1', header: '部署窗口', question: '选择哪个部署窗口？', isOther: true, isSecret: false,
        options: [
          { label: '今晚', description: '影响小' },
          { label: '明早', description: '更稳妥' },
        ],
      },
    ],
    ...overrides,
  };
}
function inputEvent(rpcId: CodexJsonRpcId = 0, raw: Record<string, unknown> = {}): CodexUserInputRequestEvent {
  return normalizeCodexUserInputRequest(userInputRaw(raw), rpcId);
}
function resolvedEvent(threadId: string, requestId: CodexJsonRpcId): CodexNormalizedEvent {
  const event = normalizeCodexServerNotification('serverRequest/resolved', { threadId, requestId });
  assert.ok(event);
  return event!;
}
function turnCompletedEvent(threadId: string, turnId: string, status = 'completed'): CodexNormalizedEvent {
  const event = normalizeCodexServerNotification('turn/completed', { threadId, turn: { id: turnId, status } });
  assert.ok(event);
  return event!;
}

interface Rig {
  dir: string;
  ledgerPath: string;
  broker: DshApprovalBroker;
  state: {
    enabled: boolean;
    ready: boolean;
    excluded: boolean;
    ingestCalls: number;
    ingestImpl: (request: AttentionRequest, options: { shouldAbandon: () => boolean }) => Promise<{ kind: string }>;
    respondCalls: Array<{ event: CodexUserInputRequestEvent; answers: CodexUserInputAnswers }>;
    respondImpl?: () => Promise<void>;
    now: number;
    ttl: number;
    diagnostics: string[];
  };
  bridge: CodexQuestionBridge;
  resolutions(requestId: string): ResolutionRecord[];
  cleanup(): void;
}

function makeRig(overrides: Partial<CodexQuestionBridgeOptions> = {}): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-question-bridge-'));
  const ledgerPath = join(dir, 'ledger.jsonl');
  const broker = new DshApprovalBroker();
  const state: Rig['state'] = {
    enabled: true, ready: true, excluded: false,
    ingestCalls: 0,
    ingestImpl: async () => ({ kind: 'ingested' }),
    respondCalls: [],
    now: 1_000_000, ttl: 60_000, diagnostics: [],
  };
  const bridge = new CodexQuestionBridge({
    broker,
    ledgerPath,
    isEnabled: () => state.enabled,
    isReady: () => state.ready,
    isExcluded: () => state.excluded,
    ingest: async (request, options) => { state.ingestCalls += 1; return state.ingestImpl(request, options); },
    respond: async (event, answers) => {
      state.respondCalls.push({ event, answers });
      if (state.respondImpl) await state.respondImpl();
    },
    nowMs: () => state.now,
    outcomeTtlMs: state.ttl,
    onDiagnostic: (message) => { state.diagnostics.push(message); },
    ...overrides,
  });
  return {
    dir, ledgerPath, broker, state, bridge,
    resolutions(requestId: string) {
      return (new Ledger(ledgerPath).all() as LedgerEvent[])
        .filter((event): event is Extract<LedgerEvent, { kind: 'resolution' }> => event.kind === 'resolution')
        .map((event) => event.resolution)
        .filter((resolution) => resolution.requestId === requestId);
    },
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}

function freshBridge(ledgerPath: string, nowMs: number): { broker: DshApprovalBroker; bridge: CodexQuestionBridge } {
  const broker = new DshApprovalBroker();
  const bridge = new CodexQuestionBridge({
    broker, ledgerPath,
    isEnabled: () => true, isReady: () => true,
    ingest: async () => ({ kind: 'ingested' }),
    respond: async () => {},
    nowMs: () => nowMs,
  });
  return { broker, bridge };
}

test('bridge never claims when source disabled, Hozo not ready, excluded or duplicate; claim opens a codex.question gate with source allowCustom and never auto-answers', async () => {
  const rig = makeRig();
  try {
    const event = inputEvent(11);
    const requestId = codexQuestionRequestId(event);
    assert.match(requestId, /^codex:question:[0-9a-f]{32}$/);
    rig.state.enabled = false;
    rig.bridge.handleEvent(event);
    await delay(5);
    assert.equal(rig.broker.has(requestId), false);
    rig.state.enabled = true; rig.state.ready = false;
    rig.bridge.handleEvent(event);
    await delay(5);
    assert.equal(rig.broker.has(requestId), false);
    rig.state.ready = true; rig.state.excluded = true;
    rig.bridge.handleEvent(event);
    await delay(5);
    assert.equal(rig.broker.has(requestId), false);
    assert.equal(rig.state.ingestCalls, 0, 'guards run before ingest');
    rig.state.excluded = false;
    rig.bridge.handleEvent(event);
    await waitFor(() => rig.broker.has(requestId), 'pending codex.question lease');
    const view = rig.broker.view(requestId) as any;
    assert.equal(view.capability, CODEX_QUESTION_CAPABILITY);
    assert.equal(view.options, undefined, 'a question gate has no approval verbs/options');
    assert.equal(view.questions.length, 1);
    assert.equal(view.questions[0].allowCustom, true, 'isOther=true is preserved as the source allowCustom fact');
    assert.equal(rig.state.ingestCalls, 1);
    assert.equal(rig.state.respondCalls.length, 0, 'no automatic answer while pending');
    assert.equal(rig.resolutions(requestId).length, 0);
    // Duplicate delivery (even on another connection id with the same business key) is idempotent.
    rig.bridge.handleEvent(inputEvent(12));
    await delay(10);
    assert.equal(rig.state.ingestCalls, 1);
    assert.equal(rig.state.respondCalls.length, 0);
    // isOther=false is kept as allowCustom=false through the broker copy.
    const noCustom = inputEvent(13, {
      itemId: 'call_2',
      questions: [{ id: 'q1', header: 'Pick', question: 'Only options', isOther: false, isSecret: false, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] }],
    });
    const noCustomId = codexQuestionRequestId(noCustom);
    rig.bridge.handleEvent(noCustom);
    await waitFor(() => rig.broker.has(noCustomId), 'second pending');
    const noCustomView = rig.broker.view(noCustomId) as any;
    assert.equal(noCustomView.questions[0].allowCustom, false);
    rig.bridge.detach('connection-lost');
    await waitFor(() => rig.resolutions(requestId).length === 1 && rig.resolutions(noCustomId).length === 1, 'detach settles both');
  } finally { rig.cleanup(); }
});

test('isSecret and malformed/option-less/duplicate requests are never claimed, displayed or answered (fail closed)', async () => {
  const rig = makeRig();
  try {
    const secret = inputEvent(21, { questions: [{ id: 'q1', header: 'Secret', question: 'Enter token', isOther: true, isSecret: true, options: [{ label: 'A', description: '' }] }] });
    rig.bridge.handleEvent(secret);
    await delay(5);
    assert.equal(rig.broker.pendingIds().length, 0);
    assert.equal(rig.state.ingestCalls, 0);
    assert.equal(rig.state.respondCalls.length, 0);
    assert.equal(rig.resolutions(codexQuestionRequestId(secret)).length, 0);
    const mixed = inputEvent(22, {
      itemId: 'call_mixed',
      questions: [
        { id: 'q1', header: 'Visible', question: 'Normal?', isOther: true, isSecret: false, options: [{ label: 'A', description: '' }] },
        { id: 'q2', header: 'Secret', question: 'Secret?', isOther: false, isSecret: true, options: [{ label: 'B', description: '' }] },
      ],
    });
    rig.bridge.handleEvent(mixed);
    await delay(5);
    assert.equal(rig.broker.pendingIds().length, 0, 'one secret question makes the whole batch unclaimed');
    const optionless = inputEvent(23, { itemId: 'call_noopt', questions: [{ id: 'q1', header: 'H', question: 'Q?', isOther: true, isSecret: false, options: null }] });
    rig.bridge.handleEvent(optionless);
    const emptyOptions = inputEvent(24, { itemId: 'call_emptyopt', questions: [{ id: 'q1', header: 'H', question: 'Q?', isOther: true, isSecret: false, options: [] }] });
    rig.bridge.handleEvent(emptyOptions);
    const emptyQuestion = inputEvent(25, { itemId: 'call_emptyq', questions: [{ id: 'q1', header: 'H', question: '   ', isOther: true, isSecret: false, options: [{ label: 'A', description: '' }] }] });
    rig.bridge.handleEvent(emptyQuestion);
    const duplicateLabels = inputEvent(26, { itemId: 'call_dupopt', questions: [{ id: 'q1', header: 'H', question: 'Q?', isOther: true, isSecret: false, options: [{ label: 'A', description: '' }, { label: 'A', description: 'again' }] }] });
    rig.bridge.handleEvent(duplicateLabels);
    // Duplicate question ids / empty option labels are rejected by the normalizer; bypass it to prove the bridge gate also fails closed.
    const valid = inputEvent(27, { itemId: 'call_dupq' });
    const duplicateQuestions: CodexUserInputRequestEvent = { ...valid, questions: [valid.questions[0], { ...valid.questions[0] }] };
    rig.bridge.handleEvent(duplicateQuestions);
    const badLabel: CodexUserInputRequestEvent = { ...valid, questions: [{ ...valid.questions[0], options: [{ label: '  ', description: '' }] }] };
    rig.bridge.handleEvent(badLabel);
    await delay(10);
    assert.equal(rig.broker.pendingIds().length, 0);
    assert.equal(rig.state.ingestCalls, 0, 'invalid/secret requests never reach ingest');
    assert.equal(rig.state.respondCalls.length, 0);
    assert.equal(rig.state.diagnostics.some(d => d.includes('secret_question')), true);
    assert.equal(rig.state.diagnostics.some(d => d.includes('missing_options')), true);
    assert.equal(rig.state.diagnostics.some(d => d.includes('empty_question_text')), true);
    assert.equal(rig.state.diagnostics.some(d => d.includes('duplicate_option_label')), true);
    assert.equal(rig.state.diagnostics.some(d => d.includes('duplicate_question_id')), true);
    assert.equal(rig.state.diagnostics.some(d => d.includes('invalid_options')), true);
    assert.equal(rig.state.diagnostics.join(' ').includes('Enter token'), false, 'diagnostics never echo question text');
    assert.equal(rig.state.diagnostics.join(' ').includes('Secret'), false);
  } finally { rig.cleanup(); }
});

test('attention request preview/evidence are visible-only and sourceRef marks an archive source decision', () => {
  const event = inputEvent(31, {
    questions: [
      { id: 'q1', header: 'Header A', question: 'First question?', isOther: true, isSecret: false, options: [{ label: 'A1', description: 'desc A1' }, { label: 'A2', description: 'desc A2' }] },
      { id: 'q2', header: 'Header B', question: 'Second question?', isOther: false, isSecret: false, options: [{ label: 'B1', description: 'desc B1' }] },
    ],
  });
  const admitted = codexQuestionAdmission(event);
  assert.equal(admitted.ok, true);
  if (!admitted.ok) return;
  const request = codexQuestionAttentionRequest(event, admitted.questions, 1000);
  assert.equal(request.id, codexQuestionRequestId(event));
  assert.equal(request.source, 'codex');
  assert.equal(request.class, 'decide');
  assert.equal(request.priority, 2);
  assert.equal(request.kind, 'decision');
  assert.equal(request.noMerge, true);
  assert.equal(request.provenance, 'agent_request');
  assert.equal(request.summary, 'Codex 提问：First question?（共 2 题）');
  const evidence = request.evidenceText ?? '';
  assert.ok(evidence.includes('[Header A] First question?'));
  assert.ok(evidence.includes('选项: A1 — desc A1 | A2 — desc A2'));
  assert.ok(evidence.includes('[Header B] Second question?'));
  assert.ok(evidence.includes('选项: B1 — desc B1'));
  assert.equal(evidence.includes('isSecret'), false);
  assert.equal(evidence.includes('secret'), false);
  assert.equal(evidence.includes('answers'), false);
  assert.equal(isSourceDecisionRequest(request), true);
  assert.equal(typeof request.sourceRef?.questionRequestId, 'string');
  assert.equal(request.sourceRef?.codexQuestionMethod, 'item/tool/requestUserInput');
  assert.equal(request.sourceRef?.threadId, 'thread-1');
  assert.equal(request.sourceRef?.questionCount, 2);
  // A long first question is clipped in the preview but complete in evidenceText.
  const long = inputEvent(32, {
    itemId: 'call_long',
    questions: [{ id: 'q1', header: 'H', question: 'x'.repeat(500), isOther: true, isSecret: false, options: [{ label: 'L', description: '' }] }],
  });
  const admittedLong = codexQuestionAdmission(long);
  assert.equal(admittedLong.ok, true);
  if (!admittedLong.ok) return;
  const longRequest = codexQuestionAttentionRequest(long, admittedLong.questions, 1000);
  assert.equal(longRequest.summary.length, 400);
  assert.ok((longRequest.evidenceText ?? '').includes('x'.repeat(500)));
});

test('admitted question maps single answers to the Codex answers map with the same JSON-RPC id; submitted has no receipt and answer text never reaches the ledger', async () => {
  const rig = makeRig();
  try {
    const event = inputEvent(0);
    const requestId = codexQuestionRequestId(event);
    rig.bridge.handleEvent(event);
    await waitFor(() => rig.broker.has(requestId), 'pending');
    assert.equal(rig.state.respondCalls.length, 0, 'never auto-answers');
    const bad = rig.broker.resolveQuestion(requestId, [{ id: 'q1', selected: [] }]);
    assert.equal(bad.ok, false, 'incomplete answer rejected by the broker');
    assert.equal(rig.state.respondCalls.length, 0);
    assert.equal(rig.resolutions(requestId).length, 0);
    const ok = rig.broker.resolveQuestion(requestId, [{ id: 'q1', selected: ['明早'] }]);
    assert.equal(ok.ok, true);
    await waitFor(() => rig.state.respondCalls.length === 1, 'answer writeback');
    assert.equal(rig.state.respondCalls[0].event.jsonRpcId, 0, 'same numeric JSON-RPC id');
    assert.deepEqual({ ...rig.state.respondCalls[0].answers }, { q1: { answers: ['明早'] } });
    await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'submitted'), 'submitted resolution');
    const submitted = rig.resolutions(requestId)[0];
    assert.equal(submitted.capability, CODEX_QUESTION_CAPABILITY);
    assert.equal(submitted.verb, 'answer');
    assert.equal(submitted.by, 'user');
    assert.equal(submitted.idempotencyKey, requestId + ':answer:1');
    assert.equal(submitted.receipt, undefined, 'submitted carries no success/adoption receipt');
    assert.equal(submitted.settledAt, undefined);
    assert.deepEqual(submitted.choice, { questionCount: 1, customCount: 0, choiceDiffered: true });
    assert.equal(rig.broker.has(requestId), false);
    assert.equal(rig.bridge.activeResolutionIds().length, 1, 'submitted is still awaiting source resolution');
    const raw = readFileSync(rig.ledgerPath, 'utf8');
    assert.equal(raw.includes('明早'), false, 'answer text never enters the ledger');
    assert.equal(raw.includes('今晚'), false, 'option label never enters the ledger');

    // Custom text on isOther=true: accepted; choice stays content-free.
    const custom = inputEvent(1, { itemId: 'call_custom' });
    const customId = codexQuestionRequestId(custom);
    rig.bridge.handleEvent(custom);
    await waitFor(() => rig.broker.has(customId), 'custom pending');
    const customText = '自定义回答 SENSITIVE_ANSWER_73f9';
    assert.equal(rig.broker.resolveQuestion(customId, [{ id: 'q1', selected: [], custom: customText }]).ok, true);
    await waitFor(() => rig.state.respondCalls.length === 2, 'custom writeback');
    assert.deepEqual({ ...rig.state.respondCalls[1].answers }, { q1: { answers: [customText] } });
    await waitFor(() => rig.resolutions(customId).some(r => r.status === 'submitted'), 'custom submitted');
    const customSubmitted = rig.resolutions(customId)[0];
    assert.deepEqual(customSubmitted.choice, { questionCount: 1, customCount: 1, choiceDiffered: true });
    assert.equal(readFileSync(rig.ledgerPath, 'utf8').includes('SENSITIVE_ANSWER_73f9'), false, 'custom answer text never enters the ledger');

    // serverRequest/resolved after Hozo submitted settles immediately as unconfirmed (Codex has no item/completed for this item).
    rig.bridge.handleEvent(resolvedEvent('thread-1', 0));
    await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'timeout'), 'unconfirmed terminal after resolved');
    const final = rig.resolutions(requestId).at(-1)!;
    assert.equal(final.status, 'timeout');
    assert.equal(final.verb, 'answer');
    assert.equal(final.by, 'user');
    assert.equal(final.receipt?.source, 'codex');
    assert.equal(final.receipt?.outcome, CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED);
    assert.match(final.receipt?.detail ?? '', /serverRequest\/resolved cleared the pending request/);
    assert.match(final.receipt?.detail ?? '', /adoption is unconfirmed/);
    assert.match(final.receipt?.detail ?? '', /no item\/completed for item\/tool\/requestUserInput/);
    assert.equal(final.error, 'Codex answer adoption unconfirmed');
    assert.equal(isCodexTerminalResolution(final), true);
    assert.equal(rig.resolutions(requestId).some(r => r.status === 'succeeded'), false);
    assert.equal(rig.bridge.activeResolutionIds().length, 1, 'the other submitted question is still awaiting resolution');
    const count = rig.resolutions(requestId).length;
    rig.bridge.handleEvent(resolvedEvent('thread-1', 0));
    await delay(10);
    assert.equal(rig.resolutions(requestId).length, count, 'a repeated resolved never rewrites a settled record');
    rig.bridge.handleEvent(turnCompletedEvent('thread-1', 'turn-1', 'completed'));
    await waitFor(() => rig.resolutions(customId).some(r => r.status === 'timeout'), 'turn end settles the remaining submitted question');
    const customFinal = rig.resolutions(customId).at(-1)!;
    assert.equal(customFinal.receipt?.outcome, CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED);
    assert.match(customFinal.receipt?.detail ?? '', /turn\/completed status=completed/);
    assert.equal(rig.bridge.activeResolutionIds().length, 0);
    assert.equal(readFileSync(rig.ledgerPath, 'utf8').includes('SENSITIVE_ANSWER_73f9'), false);
  } finally { rig.cleanup(); }
});

test('serverRequest/resolved before a Hozo answer cancels the card and records returned_to_source/question-cleared; numeric and string ids/threads are distinct', async () => {
  const rig = makeRig();
  try {
    const numeric = inputEvent(41, { itemId: 'call_n' });
    const text = inputEvent('41', { itemId: 'call_s' });
    const otherThread = inputEvent(42, { itemId: 'call_o', threadId: 'thread-2' });
    const numericId = codexQuestionRequestId(numeric);
    const textId = codexQuestionRequestId(text);
    const otherId = codexQuestionRequestId(otherThread);
    rig.bridge.handleEvent(numeric); rig.bridge.handleEvent(text); rig.bridge.handleEvent(otherThread);
    await waitFor(() => rig.broker.has(numericId) && rig.broker.has(textId) && rig.broker.has(otherId), 'three pending');
    rig.bridge.handleEvent(resolvedEvent('thread-1', '41'));
    await waitFor(() => rig.resolutions(textId).length === 1, 'string id cleared');
    const record = rig.resolutions(textId)[0];
    assert.equal(record.status, 'returned_to_source');
    assert.equal(record.capability, CODEX_QUESTION_CAPABILITY);
    assert.equal(record.verb, undefined);
    assert.equal(record.by, undefined);
    assert.equal(record.receipt?.source, 'codex');
    assert.equal(record.receipt?.outcome, CODEX_QUESTION_OUTCOMES.QUESTION_CLEARED);
    assert.match(record.error ?? '', /another client may have answered first/);
    assert.equal(rig.broker.has(textId), false);
    assert.equal(rig.broker.has(numericId), true, 'numeric id 41 is not string 41');
    assert.equal(rig.resolutions(numericId).length, 0);
    assert.equal(rig.broker.has(otherId), true, 'another thread is untouched');
    assert.equal(rig.broker.resolveQuestion(textId, [{ id: 'q1', selected: ['今晚'] }]).ok, false, 'a cleared question cannot be answered later');
    assert.equal(rig.state.respondCalls.length, 0);
    rig.bridge.handleEvent(resolvedEvent('thread-1', 41));
    await waitFor(() => rig.resolutions(numericId).length === 1, 'numeric id cleared');
    rig.bridge.handleEvent(resolvedEvent('thread-2', 42));
    await waitFor(() => rig.resolutions(otherId).length === 1, 'other thread cleared');
    assert.equal(rig.resolutions(numericId).some(r => r.status === 'submitted' || r.status === 'succeeded'), false);
    assert.equal(rig.resolutions(otherId).some(r => r.status === 'submitted' || r.status === 'succeeded'), false);
  } finally { rig.cleanup(); }
});

test('write failures (NOT_PENDING/MISMATCH or generic) record non-success returned_to_source, never submitted; resolved during submit still ends unconfirmed', async () => {
  const rig = makeRig();
  try {
    for (const [code, expectedOutcome] of [
      ['SERVER_REQUEST_NOT_PENDING', CODEX_QUESTION_OUTCOMES.ANSWER_NOT_SUBMITTED],
      ['SERVER_REQUEST_MISMATCH', CODEX_QUESTION_OUTCOMES.ANSWER_NOT_SUBMITTED],
      ['WRITE_FAILED', CODEX_QUESTION_OUTCOMES.CONNECTION_LOST],
    ] as const) {
      rig.state.respondImpl = async () => { throw new CodexAppServerError(code, 'write failed'); };
      const event = inputEvent(51, { itemId: 'call_' + code });
      const requestId = codexQuestionRequestId(event);
      rig.bridge.handleEvent(event);
      await waitFor(() => rig.broker.has(requestId), 'pending ' + code);
      assert.equal(rig.broker.resolveQuestion(requestId, [{ id: 'q1', selected: ['今晚'] }]).ok, true);
      await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'returned_to_source'), 'returned ' + code);
      const record = rig.resolutions(requestId).at(-1)!;
      assert.equal(record.receipt?.outcome, expectedOutcome, code);
      assert.equal(record.verb, undefined, code + ': no delivered answer verb');
      assert.equal(record.by, undefined);
      assert.equal(rig.resolutions(requestId).some(r => r.status === 'submitted' || r.status === 'succeeded' || r.status === 'timeout'), false, code);
    }

    // resolved while the write is in flight: the client write succeeds, then the question settles unconfirmed (not success).
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    rig.state.respondImpl = async () => { await gate; };
    const raced = inputEvent(52, { itemId: 'call_raced' });
    const racedId = codexQuestionRequestId(raced);
    rig.bridge.handleEvent(raced);
    await waitFor(() => rig.broker.has(racedId), 'raced pending');
    assert.equal(rig.broker.resolveQuestion(racedId, [{ id: 'q1', selected: ['明早'] }]).ok, true);
    await waitFor(() => rig.state.respondCalls.length >= 4, 'write in flight');
    rig.bridge.handleEvent(resolvedEvent('thread-1', 52));
    await delay(5);
    assert.equal(rig.resolutions(racedId).length, 0, 'no premature submitted/timeout while the write is in flight');
    release();
    await waitFor(() => rig.resolutions(racedId).some(r => r.status === 'timeout'), 'raced submitted then unconfirmed');
    assert.deepEqual(rig.resolutions(racedId).map(r => r.status), ['submitted', 'timeout']);
    assert.equal(rig.resolutions(racedId).at(-1)?.receipt?.outcome, CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED);
    assert.equal(rig.bridge.activeResolutionIds().length, 0);
  } finally { rig.cleanup(); }
});

test('turn/completed and detach settle honestly: undecided leases are cancelled without a write; submitted becomes unconfirmed', async () => {
  for (const reason of ['connection-lost', 'source-disabled', 'daemon-close'] as CodexQuestionDetachReason[]) {
    const rig = makeRig();
    try {
      const pendingEvent = inputEvent(61, { itemId: 'pending_' + reason });
      const pendingId = codexQuestionRequestId(pendingEvent);
      rig.bridge.handleEvent(pendingEvent);
      await waitFor(() => rig.broker.has(pendingId), 'pending');
      rig.bridge.detach(reason);
      await waitFor(() => rig.resolutions(pendingId).some(r => r.status === 'returned_to_source'), 'detached pending');
      const pendingRecord = rig.resolutions(pendingId).at(-1)!;
      assert.equal(pendingRecord.receipt?.outcome, CODEX_QUESTION_OUTCOMES.CONNECTION_LOST);
      assert.equal(pendingRecord.verb, undefined);
      assert.equal(pendingRecord.by, undefined);
      assert.equal(rig.broker.has(pendingId), false);
      assert.equal(rig.state.respondCalls.length, 0, reason + ': never auto-answers');

      const submittedEvent = inputEvent(62, { itemId: 'submitted_' + reason });
      const submittedId = codexQuestionRequestId(submittedEvent);
      rig.state.respondImpl = async () => {};
      rig.state.now += 10;
      rig.bridge.handleEvent(submittedEvent);
      await waitFor(() => rig.broker.has(submittedId), 'submitted pending');
      assert.equal(rig.broker.resolveQuestion(submittedId, [{ id: 'q1', selected: ['今晚'] }]).ok, true);
      await waitFor(() => rig.resolutions(submittedId).some(r => r.status === 'submitted'), 'submitted');
      rig.bridge.detach(reason);
      await waitFor(() => rig.resolutions(submittedId).some(r => r.status === 'timeout'), 'detached submitted');
      const final = rig.resolutions(submittedId).at(-1)!;
      assert.equal(final.receipt?.outcome, CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED);
      assert.match(final.receipt?.detail ?? '', /adoption of the answers is unconfirmed/);
      assert.equal(rig.state.respondCalls.length, 1, 'only the explicit user answer was written');
      assert.equal(rig.bridge.activeResolutionIds().length, 0);
    } finally { rig.cleanup(); }
  }
  // turn/completed before any Hozo answer clears the card with a source-cleared non-success.
  const rig = makeRig();
  try {
    const early = inputEvent(63, { itemId: 'turn_early' });
    const earlyId = codexQuestionRequestId(early);
    rig.bridge.handleEvent(early);
    await waitFor(() => rig.broker.has(earlyId), 'early pending');
    rig.bridge.handleEvent(turnCompletedEvent('thread-1', 'turn-1', 'interrupted'));
    await waitFor(() => rig.resolutions(earlyId).some(r => r.status === 'returned_to_source'), 'turn-end cleared');
    const record = rig.resolutions(earlyId).at(-1)!;
    assert.equal(record.receipt?.outcome, CODEX_QUESTION_OUTCOMES.QUESTION_CLEARED);
    assert.match(record.receipt?.detail ?? '', /turn\/completed status=interrupted/);
    assert.equal(rig.state.respondCalls.length, 0);
  } finally { rig.cleanup(); }
  // shutdown detaches with daemon-close and disposes the bridge.
  const shutting = makeRig();
  try {
    const event = inputEvent(64, { itemId: 'shutdown' });
    const requestId = codexQuestionRequestId(event);
    shutting.bridge.handleEvent(event);
    await waitFor(() => shutting.broker.has(requestId), 'shutdown pending');
    await shutting.bridge.shutdown();
    await waitFor(() => shutting.resolutions(requestId).some(r => r.status === 'returned_to_source'), 'shutdown resolution');
    assert.equal(shutting.resolutions(requestId).at(-1)?.receipt?.outcome, CODEX_QUESTION_OUTCOMES.CONNECTION_LOST);
    const later = inputEvent(65, { itemId: 'after_shutdown' });
    shutting.bridge.handleEvent(later);
    await delay(5);
    assert.equal(shutting.broker.has(codexQuestionRequestId(later)), false);
    assert.equal(shutting.state.ingestCalls, 1);
  } finally { shutting.cleanup(); }
});

test('outcome TTL and generic sweep: active submitted is skipped; expired/fallback timeout carries the terminal unconfirmed receipt', async () => {
  const rig = makeRig({ outcomeTtlMs: 1_000 });
  try {
    rig.state.respondImpl = async () => {};
    const event = inputEvent(71);
    const requestId = codexQuestionRequestId(event);
    rig.bridge.handleEvent(event);
    await waitFor(() => rig.broker.has(requestId), 'pending');
    assert.equal(rig.broker.resolveQuestion(requestId, [{ id: 'q1', selected: ['今晚'] }]).ok, true);
    await waitFor(() => rig.resolutions(requestId).some(r => r.status === 'submitted'), 'submitted');
    assert.equal(rig.bridge.activeResolutionIds().length, 1);
    // The generic 30s sweep must not kill an active submitted question owned by the bridge.
    rig.state.now += 31_000;
    assert.equal(sweepSubmittedResolutions(new Ledger(rig.ledgerPath), rig.state.now, { skipIds: rig.bridge.activeResolutionIds() }), 0);
    assert.equal(rig.resolutions(requestId).at(-1)?.status, 'submitted');
    assert.equal(rig.bridge.pruneExpired(rig.state.now), 1);
    const expired = rig.resolutions(requestId).at(-1)!;
    assert.equal(expired.status, 'timeout');
    assert.equal(expired.verb, 'answer');
    assert.equal(expired.receipt?.outcome, CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED);
    assert.match(expired.receipt?.detail ?? '', /outcome window/);
    assert.equal(isCodexTerminalResolution(expired), true);
    assert.equal(rig.bridge.activeResolutionIds().length, 0);
    rig.bridge.handleEvent(resolvedEvent('thread-1', 0));
    await delay(5);
    assert.equal(rig.resolutions(requestId).at(-1)?.status, 'timeout');
  } finally { rig.cleanup(); }
  // Generic sweep fallback (no live bridge skip): terminal receipt instead of an open awaiting_source_ack forever.
  const fallback = makeRig();
  try {
    const event = inputEvent(72, { itemId: 'sweep_fallback' });
    const requestId = codexQuestionRequestId(event);
    const admitted = codexQuestionAdmission(event);
    assert.equal(admitted.ok, true);
    if (!admitted.ok) return;
    const request = codexQuestionAttentionRequest(event, admitted.questions, fallback.state.now - 40_000);
    const ledger = new Ledger(fallback.ledgerPath);
    ledger.append({ kind: 'request_received', at: 't0', request });
    const oldAt = new Date(fallback.state.now - 31_000).toISOString();
    const submitted: ResolutionRecord = {
      id: 'res-question-sweep', requestId, verb: 'answer', by: 'user', capability: CODEX_QUESTION_CAPABILITY,
      status: 'submitted', attempt: 1, idempotencyKey: requestId + ':answer:1', at: oldAt,
    };
    ledger.append({ kind: 'resolution', at: oldAt, resolution: submitted });
    assert.deepEqual((previewArchive({ ledger, requestId }) as any).blockers.map((b: any) => b.kind), ['awaiting_source_ack']);
    assert.equal(sweepSubmittedResolutions(ledger, fallback.state.now), 1);
    const latest = fallback.resolutions(requestId).at(-1)!;
    assert.equal(latest.status, 'timeout');
    assert.equal(latest.receipt?.source, 'codex');
    assert.equal(latest.receipt?.outcome, CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED);
    assert.equal(latest.verb, 'answer');
    assert.deepEqual((previewArchive({ ledger, requestId }) as any).blockers, [], 'a terminal unconfirmed question unblocks archive');
  } finally { fallback.cleanup(); }
});

test('archive blockers: pending/submitted block; terminal question outcomes (cleared, not submitted, unconfirmed) are archiveable', () => {
  const rig = makeRig();
  try {
    const event = inputEvent(81);
    const requestId = codexQuestionRequestId(event);
    const admitted = codexQuestionAdmission(event);
    assert.equal(admitted.ok, true);
    if (!admitted.ok) return;
    const request = codexQuestionAttentionRequest(event, admitted.questions, rig.state.now);
    const ledger = new Ledger(rig.ledgerPath);
    ledger.append({ kind: 'request_received', at: 't0', request });
    const preview = () => previewArchive({ ledger, requestId });
    assert.deepEqual((preview() as any).blockers.map((b: any) => b.kind), ['pending_approval']);
    const base = { id: 'res-question-archive', requestId, capability: CODEX_QUESTION_CAPABILITY, attempt: 1, idempotencyKey: requestId + ':answer:1', at: '2027-01-01T00:00:00.000Z', verb: 'answer', by: 'user' as const };
    ledger.append({ kind: 'resolution', at: 't1', resolution: { ...base, status: 'submitted' } });
    assert.deepEqual((preview() as any).blockers.map((b: any) => b.kind), ['awaiting_source_ack']);
    for (const outcome of [CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED, CODEX_QUESTION_OUTCOMES.QUESTION_CLEARED, CODEX_QUESTION_OUTCOMES.ANSWER_NOT_SUBMITTED, CODEX_QUESTION_OUTCOMES.CONNECTION_LOST]) {
      const at = 't-' + outcome;
      ledger.append({ kind: 'resolution', at, resolution: { ...base, status: 'timeout', settledAt: at, receipt: { at, source: 'codex', outcome, detail: 'terminal' }, error: 'terminal' } });
      assert.deepEqual((preview() as any).blockers, [], outcome + ' is terminal');
      assert.equal(isCodexTerminalResolution(rig.resolutions(requestId).at(-1)), true);
    }
  } finally { rig.cleanup(); }
});

test('restart recovery: submitted becomes timeout/unconfirmed, undecided stale requests become returned_to_source; active and terminal records are untouched', async () => {
  const rig = makeRig();
  try {
    // Active submitted entry: recovery on the live bridge must not touch it.
    rig.state.respondImpl = async () => {};
    const submittedEvent = inputEvent(91, { itemId: 'submitted_restart' });
    const submittedId = codexQuestionRequestId(submittedEvent);
    rig.bridge.handleEvent(submittedEvent);
    await waitFor(() => rig.broker.has(submittedId), 'submitted pending');
    assert.equal(rig.broker.resolveQuestion(submittedId, [{ id: 'q1', selected: ['今晚'] }]).ok, true);
    await waitFor(() => rig.resolutions(submittedId).some(r => r.status === 'submitted'), 'submitted');
    assert.equal(rig.bridge.recoverFromLedger(rig.state.now), 0, 'live submitted entry is not recovered');
    assert.equal(rig.resolutions(submittedId).at(-1)?.status, 'submitted');

    // Simulated restart: a fresh bridge has no in-memory entry, so the submitted record settles as unconfirmed.
    const restarted = freshBridge(rig.ledgerPath, rig.state.now + 5);
    assert.equal(restarted.bridge.recoverFromLedger(rig.state.now + 5), 1);
    const recovered = rig.resolutions(submittedId).at(-1)!;
    assert.equal(recovered.status, 'timeout');
    assert.equal(recovered.receipt?.outcome, CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED);
    assert.match(recovered.receipt?.detail ?? '', /restarted/);
    assert.equal(recovered.verb, 'answer');
    assert.equal(isCodexTerminalResolution(recovered), true);
    assert.equal(restarted.bridge.recoverFromLedger(rig.state.now + 6), 0, 'recovery is idempotent');
  } finally { rig.cleanup(); }

  // Undecided stale request: request_received exists in the ledger without a resolution after restart.
  const pendingRig = makeRig();
  try {
    pendingRig.state.ingestImpl = async (request) => {
      new Ledger(pendingRig.ledgerPath).append({ kind: 'request_received', at: new Date(pendingRig.state.now).toISOString(), request });
      return { kind: 'ingested' };
    };
    const event = inputEvent(92, { itemId: 'undecided_restart' });
    const requestId = codexQuestionRequestId(event);
    pendingRig.bridge.handleEvent(event);
    await waitFor(() => pendingRig.broker.has(requestId), 'undecided pending');
    assert.equal(pendingRig.bridge.recoverFromLedger(pendingRig.state.now), 0, 'live undecided entry is never touched by recovery');
    assert.equal(pendingRig.resolutions(requestId).length, 0);
    const restarted = freshBridge(pendingRig.ledgerPath, pendingRig.state.now + 5);
    assert.equal(restarted.bridge.recoverFromLedger(pendingRig.state.now + 5), 1);
    const recovered = pendingRig.resolutions(requestId).at(-1)!;
    assert.equal(recovered.status, 'returned_to_source');
    assert.equal(recovered.receipt?.outcome, CODEX_QUESTION_OUTCOMES.CONNECTION_LOST);
    assert.equal(recovered.verb, undefined);
    assert.equal(recovered.by, undefined);
    assert.match(recovered.receipt?.detail ?? '', /restarted or was not attached/);
    assert.equal(isCodexTerminalResolution(recovered), true);
    assert.equal(restarted.bridge.recoverFromLedger(pendingRig.state.now + 6), 0);
    const request = new Ledger(pendingRig.ledgerPath).all()
      .filter((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received')
      .find(e => e.request.id === requestId)!.request;
    assert.deepEqual((previewArchive({ ledger: new Ledger(pendingRig.ledgerPath), requestId }) as any).blockers, [], 'recovered question no longer blocks archive');
    assert.equal(request.id, requestId);
  } finally { pendingRig.cleanup(); }
});

test('answer validation: allowCustom=false rejects custom text and requires an offered option; DSH/Claude default still allows custom', () => {
  const noCustom = [{ id: 'q1', question: 'Pick', options: [{ label: 'A' }, { label: 'B' }], allowCustom: false }];
  const ok = validateQuestionAnswers(noCustom, [{ id: 'q1', selected: ['A'] }]);
  assert.equal(ok.ok, true);
  assert.equal(validateQuestionAnswers(noCustom, [{ id: 'q1', selected: [] }]).ok, false);
  const custom = validateQuestionAnswers(noCustom, [{ id: 'q1', selected: [], custom: 'mine' }]);
  assert.equal(custom.ok, false);
  assert.match((custom as any).error, /custom answer is not allowed/);
  const overridden = validateQuestionAnswers(noCustom, [{ id: 'q1', selected: ['A'], custom: 'mine' }]);
  assert.equal(overridden.ok, false);
  const unknown = validateQuestionAnswers(noCustom, [{ id: 'q1', selected: ['Z'] }]);
  assert.equal(unknown.ok, false);
  assert.match((unknown as any).error, /not an option/);
  const defaultValue = [{ id: 'q1', question: 'Pick', options: [{ label: 'A' }] }];
  assert.equal(validateQuestionAnswers(defaultValue, [{ id: 'q1', selected: [], custom: 'mine' }]).ok, true, 'absent allowCustom keeps DSH/Claude custom answers');
  assert.equal(validateQuestionAnswers(defaultValue, [{ id: 'q1', selected: ['A', 'B'] }]).ok, false, 'single-select accepts at most one option');
  // Codex-specific mapping rejects custom when the source fact is isOther=false, and rejects multiple selected values.
  const codexQuestions = [{ id: 'q1', header: 'H', question: 'Q', options: [{ label: 'A', description: '' }, { label: 'B', description: '' }], isOther: false, isSecret: false }];
  assert.equal(JSON.stringify(codexUserInputAnswers(codexQuestions, [{ id: 'q1', selected: ['A'] }])), JSON.stringify({ q1: { answers: ['A'] } }));
  assert.equal(codexUserInputAnswers(codexQuestions, [{ id: 'q1', selected: [], custom: 'mine' }]), null);
  assert.equal(codexUserInputAnswers(codexQuestions, [{ id: 'q1', selected: ['A', 'B'] }]), null);
  assert.equal(codexUserInputAnswers(codexQuestions, [{ id: 'q1', selected: ['Z'] }]), null);
  const answers = codexUserInputAnswers([{ ...codexQuestions[0], isOther: true }], [{ id: 'q1', selected: [], custom: 'mine' }]);
  assert.equal(JSON.stringify(answers), JSON.stringify({ q1: { answers: ['mine'] } }));
});
