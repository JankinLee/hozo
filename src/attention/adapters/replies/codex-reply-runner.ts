import { Ledger } from '../../infrastructure/ledger.js';
import { CodexAppServerError, type CodexTurnCompletedEvent } from '../integrations/codex-app-server.js';
import type { CodexThreadRuntimeSnapshot, CodexThreadSessionResolution } from '../integrations/codex-app-server-attach.js';
import {
  applyCodexReplyTurnCompleted,
  codexReplyErrorStatus,
  failActiveCodexReplies,
  latestCodexRepliesById,
  markCodexReplyBeforeSendFailed,
  markCodexReplyRunning,
  markCodexReplyUnconfirmed,
  sweepCodexReplyTimeouts,
  type CodexReplyDetachReason,
  type CodexReplyThreadResolution,
  type StartCodexReplyResult,
} from './codex-reply.js';

/**
 * Minimal app-server surface used by the reply runner. The daemon injects the live
 * CodexAppServerAttacher; unit tests inject a fake. It never starts/stops a daemon, never calls
 * thread/start, never steers and never queues.
 */
export interface CodexReplyAppServer {
  isAttached(): boolean;
  threadRead(threadId: string): Promise<CodexThreadRuntimeSnapshot>;
  threadResume(threadId: string): Promise<CodexThreadRuntimeSnapshot>;
  turnStart(threadId: string, text: string): Promise<{ turnId: string }>;
  isThreadSubscribed(threadId: string): boolean;
  knownTurnIds(threadId: string): Set<string>;
  resolveThreadIdBySession(sessionId: string): CodexThreadSessionResolution;
}

export interface CodexReplyRunnerOptions {
  ledgerPath: string;
  appServer: CodexReplyAppServer;
  isEnabled?: () => boolean;
  nowMs?: () => number;
}

export interface CodexReplyRunner {
  /** Resolve a legacy card (no rollout threadId) through a unique attached thread session mapping. */
  resolveThreadId(sessionId: string): CodexReplyThreadResolution;
  /** Drive one submitting reply record through preflight + turn/start. Idempotent single-flight. */
  start(replyId: string): Promise<StartCodexReplyResult>;
  /** Feed real turn/completed events (threadId+turnId correlation only). */
  handleTurnCompleted(event: Pick<CodexTurnCompletedEvent, 'threadId' | 'turnId' | 'status'>): void;
  /** Connection loss / source disabled / shutdown: every active reply becomes unconfirmed. */
  handleDetach(reason: CodexReplyDetachReason): void;
  sweep(nowMs?: number): void;
  close(): void;
  isAttached(): boolean;
}

function safeMessage(key: string): string {
  switch (key) {
    case 'not_attached': return 'Codex app-server is not attached';
    case 'source_disabled': return 'Codex source is disabled';
    case 'thread_active': return 'Codex thread has an active turn; wait for it to finish or answer in Codex';
    case 'thread_system_error': return 'Codex reported a system error for this thread';
    case 'thread_map_mismatch': return 'the Codex thread does not match this transcript item';
    case 'thread_status_unknown': return 'Codex thread status could not be confirmed';
    case 'thread_unavailable': return 'Codex thread could not be read from the attached app-server';
    case 'thread_resume_failed': return 'Codex thread could not be resumed';
    case 'turn_start_rejected': return 'Codex app-server rejected the new turn; nothing was sent — wait and retry';
    case 'turn_start_timeout': return 'Codex did not confirm the new turn in time; it may have started — check Codex before sending again';
    case 'connection_lost': return 'The Codex connection closed before the new turn was confirmed; it may have started — check Codex before sending again';
    case 'turn_not_created': return 'Codex did not create a new turn (input may have been merged into an active turn) — check Codex before sending again';
    case 'turn_start_unconfirmed': return 'The new Codex turn could not be confirmed; it may have started — check Codex before sending again';
    default: return 'Codex reply could not be confirmed';
  }
}

function classifyReadFailure(error: unknown): { code: string; message: string } {
  if (error instanceof CodexAppServerError) {
    if (error.code === 'CLOSED') return { code: 'not_attached', message: safeMessage('not_attached') };
    if (error.code === 'INVALID_RESPONSE') return { code: 'thread_status_unknown', message: safeMessage('thread_status_unknown') };
    return { code: 'thread_unavailable', message: safeMessage('thread_unavailable') };
  }
  return { code: 'thread_unavailable', message: safeMessage('thread_unavailable') };
}

function classifyResumeFailure(error: unknown): { code: string; message: string } {
  if (error instanceof CodexAppServerError) {
    if (error.code === 'CLOSED') return { code: 'not_attached', message: safeMessage('not_attached') };
    if (error.code === 'INVALID_RESPONSE') return { code: 'thread_status_unknown', message: safeMessage('thread_status_unknown') };
    return { code: 'thread_resume_failed', message: safeMessage('thread_resume_failed') };
  }
  return { code: 'thread_resume_failed', message: safeMessage('thread_resume_failed') };
}

function validateThreadSnapshot(snapshot: CodexThreadRuntimeSnapshot, threadId: string, sessionId: string): { code: string; message: string } | undefined {
  if (!snapshot || snapshot.id !== threadId) return { code: 'thread_map_mismatch', message: safeMessage('thread_map_mismatch') };
  if (snapshot.sessionId && sessionId && snapshot.sessionId !== sessionId) {
    return { code: 'thread_map_mismatch', message: safeMessage('thread_map_mismatch') };
  }
  return undefined;
}

function statusProblem(snapshot: CodexThreadRuntimeSnapshot): { code: string; message: string } | undefined {
  if (snapshot.status === 'active') return { code: 'thread_active', message: safeMessage('thread_active') };
  if (snapshot.status === 'systemError') return { code: 'thread_system_error', message: safeMessage('thread_system_error') };
  return undefined;
}

/**
 * Drives durable Codex reply records: preflight (mapping + attached + idle), optional thread/resume
 * for a not-loaded thread, then exactly one turn/start. It never retries automatically. A safe
 * pre-send failure is recorded as retryable failed; anything uncertain is unconfirmed.
 */
export function createCodexReplyRunner(options: CodexReplyRunnerOptions): CodexReplyRunner {
  const { ledgerPath, appServer } = options;
  const now = (): Date => new Date(options.nowMs ? options.nowMs() : Date.now());
  const inFlight = new Map<string, Promise<StartCodexReplyResult>>();
  /** Completions that arrived before the matching running record was persisted (same tick race). */
  const recentCompletions = new Map<string, { threadId: string; turnId: string; status: string }>();
  const completionKey = (threadId: string, turnId: string): string => threadId + '\u0000' + turnId;

  function latestReply(replyId: string) {
    return latestCodexRepliesById(new Ledger(ledgerPath).all()).get(replyId);
  }

  function resolveThreadId(sessionId: string): CodexReplyThreadResolution {
    let resolved: CodexThreadSessionResolution;
    try { resolved = appServer.resolveThreadIdBySession(sessionId); } catch { resolved = { reason: 'not_found' }; }
    if (resolved && resolved.reason === 'matched' && typeof resolved.threadId === 'string' && resolved.threadId.length > 0) {
      return { ok: true, threadId: resolved.threadId };
    }
    return {
      ok: false,
      code: 'thread_map_unavailable',
      error: resolved && resolved.reason === 'ambiguous'
        ? 'this Codex card maps to more than one attached Codex thread; Hozo cannot pick one'
        : 'this Codex card has no thread mapping on the attached app-server',
    };
  }

  async function run(replyId: string): Promise<StartCodexReplyResult> {
    const ledger = new Ledger(ledgerPath);
    let rec = latestCodexRepliesById(ledger.all()).get(replyId);
    if (!rec) return { ok: false, status: 404, code: 'reply_not_found', error: 'unknown replyId' };
    if (rec.state !== 'submitting') return { ok: true, reply: rec, idempotent: true };
    const failBeforeSend = (code: string, message: string): StartCodexReplyResult => {
      const next = markCodexReplyBeforeSendFailed(ledger, replyId, code, message, now());
      return {
        ok: false, status: codexReplyErrorStatus(code) ?? 409, code, error: message,
        reply: next ?? latestReply(replyId),
      };
    };
    if (options.isEnabled && !options.isEnabled()) return failBeforeSend('source_disabled', safeMessage('source_disabled'));
    if (!appServer.isAttached()) return failBeforeSend('not_attached', safeMessage('not_attached'));
    // Hozo serializes replies per thread: another active reply record on the same thread blocks this
    // one before any turn/start (two replies must never race into the same turn).
    const otherActive = [...latestCodexRepliesById(ledger.all()).values()].find(r => r.replyId !== replyId && r.threadId === rec!.threadId && (r.state === 'submitting' || r.state === 'running'));
    if (otherActive) return failBeforeSend('thread_active', safeMessage('thread_active'));

    const read = async (): Promise<CodexThreadRuntimeSnapshot | StartCodexReplyResult> => {
      try { return await appServer.threadRead(rec!.threadId); }
      catch (error) { const failure = classifyReadFailure(error); return failBeforeSend(failure.code, failure.message); }
    };
    const resume = async (): Promise<CodexThreadRuntimeSnapshot | StartCodexReplyResult> => {
      try { return await appServer.threadResume(rec!.threadId); }
      catch (error) { const failure = classifyResumeFailure(error); return failBeforeSend(failure.code, failure.message); }
    };

    // Preflight 1: read-only status. A loaded-but-active thread is rejected before anything is sent.
    let snapshot = await read();
    if ('ok' in snapshot) return snapshot;
    let problem = validateThreadSnapshot(snapshot, rec.threadId, rec.sessionId) ?? statusProblem(snapshot);
    if (problem) return failBeforeSend(problem.code, problem.message);

    if (snapshot.status === 'notLoaded') {
      const resumed = await resume();
      if ('ok' in resumed) return resumed;
      problem = validateThreadSnapshot(resumed, rec.threadId, rec.sessionId) ?? statusProblem(resumed);
      if (problem) return failBeforeSend(problem.code, problem.message);
      if (resumed.status !== 'idle') return failBeforeSend('thread_status_unknown', safeMessage('thread_status_unknown'));
      snapshot = await read();
      if ('ok' in snapshot) return snapshot;
      problem = validateThreadSnapshot(snapshot, rec.threadId, rec.sessionId) ?? statusProblem(snapshot);
      if (problem) return failBeforeSend(problem.code, problem.message);
    } else if (snapshot.status === 'idle' && !appServer.isThreadSubscribed(rec.threadId)) {
      // Loaded but not yet subscribed by the attacher: resume (subscribe) without creating a thread.
      const resumed = await resume();
      if ('ok' in resumed) return resumed;
      problem = validateThreadSnapshot(resumed, rec.threadId, rec.sessionId) ?? statusProblem(resumed);
      if (problem) return failBeforeSend(problem.code, problem.message);
      if (resumed.status !== 'idle') return failBeforeSend('thread_status_unknown', safeMessage('thread_status_unknown'));
      snapshot = await read();
      if ('ok' in snapshot) return snapshot;
      problem = validateThreadSnapshot(snapshot, rec.threadId, rec.sessionId) ?? statusProblem(snapshot);
      if (problem) return failBeforeSend(problem.code, problem.message);
    }
    if (snapshot.status !== 'idle') {
      return failBeforeSend(statusProblem(snapshot)?.code ?? 'thread_status_unknown', statusProblem(snapshot)?.message ?? safeMessage('thread_status_unknown'));
    }

    // Snapshot of turns already observed before this request: if turn/start returns one of them the
    // host merged our input into an existing active turn instead of creating a new one.
    let priorTurns: Set<string>;
    try { priorTurns = appServer.knownTurnIds(rec.threadId); } catch { priorTurns = new Set<string>(); }

    // Exactly one attempt. No automatic retry, no turn/steer, no queue.
    let turn: { turnId: string };
    try {
      turn = await appServer.turnStart(rec.threadId, rec.text);
    } catch (error) {
      if (error instanceof CodexAppServerError && error.code === 'RPC_ERROR') {
        return failBeforeSend('turn_start_rejected', safeMessage('turn_start_rejected'));
      }
      const code = error instanceof CodexAppServerError && error.code === 'REQUEST_TIMEOUT' ? 'turn_start_timeout'
        : error instanceof CodexAppServerError && (error.code === 'CLOSED' || error.code === 'TRANSPORT_CLOSED' || error.code === 'WRITE_FAILED') ? 'connection_lost'
        : 'turn_start_unconfirmed';
      const next = markCodexReplyUnconfirmed(ledger, replyId, code, safeMessage(code), now());
      return { ok: true, code, reply: next ?? latestReply(replyId), idempotent: false };
    }
    const turnId = turn && typeof turn.turnId === 'string' ? turn.turnId : '';
    if (!turnId) {
      const next = markCodexReplyUnconfirmed(ledger, replyId, 'turn_start_unconfirmed', safeMessage('turn_start_unconfirmed'), now());
      return { ok: true, code: 'turn_start_unconfirmed', reply: next ?? latestReply(replyId), idempotent: false };
    }
    if (priorTurns.has(turnId)) {
      const next = markCodexReplyUnconfirmed(ledger, replyId, 'turn_not_created', safeMessage('turn_not_created'), now());
      return { ok: true, code: 'turn_not_created', reply: next ?? latestReply(replyId), idempotent: false };
    }
    const running = markCodexReplyRunning(ledger, replyId, turnId, now());
    if (!running) {
      return { ok: false, status: 409, code: 'item_in_progress', error: 'the reply state changed while sending', reply: latestReply(replyId) };
    }
    const key = completionKey(rec.threadId, turnId);
    const cached = recentCompletions.get(key);
    if (cached) {
      recentCompletions.delete(key);
      applyCodexReplyTurnCompleted(ledger, cached, now());
    }
    return { ok: true, reply: latestReply(replyId) ?? running, idempotent: false };
  }

  const detach = (reason: CodexReplyDetachReason): void => {
    try { failActiveCodexReplies(new Ledger(ledgerPath), reason, now()); } catch { /* best effort */ }
    recentCompletions.clear();
  };

  return {
    resolveThreadId,
    start(replyId: string): Promise<StartCodexReplyResult> {
      try { sweepCodexReplyTimeouts(new Ledger(ledgerPath), now().getTime()); } catch { /* sweep is best effort */ }
      const existing = inFlight.get(replyId);
      if (existing) return existing;
      const rec = latestReply(replyId);
      if (!rec) return Promise.resolve({ ok: false, status: 404, code: 'reply_not_found', error: 'unknown replyId' });
      if (rec.state !== 'submitting') return Promise.resolve({ ok: true, reply: rec, idempotent: true });
      const promise = run(replyId).catch((error: unknown): StartCodexReplyResult => {
        // Unexpected internal failure after a possible send: never claim success, never retry.
        try {
          const ledger = new Ledger(ledgerPath);
          const cur = latestCodexRepliesById(ledger.all()).get(replyId);
          if (cur && (cur.state === 'submitting' || cur.state === 'running')) {
            const next = markCodexReplyUnconfirmed(ledger, replyId, 'turn_start_unconfirmed', safeMessage('turn_start_unconfirmed'), now());
            if (next) return { ok: true, code: 'turn_start_unconfirmed', reply: next, idempotent: false };
          }
          const latest = cur ?? latestReply(replyId);
          if (latest && latest.state === 'unconfirmed') return { ok: true, code: latest.errorCode, reply: latest, idempotent: false };
          if (latest && latest.state === 'failed') return { ok: false, status: codexReplyErrorStatus(latest.errorCode) ?? 409, code: latest.errorCode, error: latest.error ?? 'Codex reply failed', reply: latest };
        } catch { /* fall through */ }
        return { ok: false, status: 500, code: 'turn_start_unconfirmed', error: 'Codex reply outcome is unconfirmed' };
      });
      inFlight.set(replyId, promise);
      void promise.finally(() => { if (inFlight.get(replyId) === promise) inFlight.delete(replyId); });
      return promise;
    },
    handleTurnCompleted(event): void {
      if (!event || typeof event.threadId !== 'string' || typeof event.turnId !== 'string') return;
      const fact = { threadId: event.threadId, turnId: event.turnId, status: typeof event.status === 'string' ? event.status : 'unknown' };
      const key = completionKey(fact.threadId, fact.turnId);
      recentCompletions.set(key, fact);
      while (recentCompletions.size > 100) {
        const oldest = recentCompletions.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        recentCompletions.delete(oldest);
      }
      try {
        const applied = applyCodexReplyTurnCompleted(new Ledger(ledgerPath), fact, now());
        if (applied) recentCompletions.delete(key);
      } catch { /* correlation is best effort; an unapplied completion stays unconfirmed, never success */ }
    },
    handleDetach(reason: CodexReplyDetachReason): void {
      detach(reason);
    },
    sweep(nowMs?: number): void {
      try { sweepCodexReplyTimeouts(new Ledger(ledgerPath), nowMs ?? now().getTime()); } catch { /* best effort */ }
    },
    close(): void {
      detach('daemon_shutdown');
    },
    isAttached(): boolean {
      try { return appServer.isAttached() === true; } catch { return false; }
    },
  };
}
