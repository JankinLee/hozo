import {
  CODEX_APP_SERVER_REQUEST_TIMEOUT_MS,
  CodexAppServerError,
  DEFAULT_CODEX_CLIENT_INFO,
  type CodexAppServerClient,
  type CodexApprovalRequestEvent,
  type CodexClientCloseInfo,
  type CodexClientInfo,
  type CodexNormalizedEvent,
  type CodexNotificationContext,
  type CodexProtocolIssue,
  type CodexSafeApprovalDecision,
  type CodexUserInputAnswers,
  type CodexUserInputRequestEvent,
} from './codex-app-server.js';
import {
  CODEX_DAEMON_WS_CLOSE_TIMEOUT_MS,
  codexDaemonControlSocketPath,
  codexDaemonControlSocketPresent,
  createCodexDaemonClient,
  type CreateCodexDaemonClientOptions,
} from './codex-app-server-websocket.js';

export const CODEX_APP_SERVER_LOADED_POLL_MS = 2_000;
export const CODEX_APP_SERVER_SOCKET_PROBE_MS = 10_000;
export const CODEX_APP_SERVER_ATTACH_RETRY_MS = [500, 1_500, 4_000] as const;
export const CODEX_APP_SERVER_RESUME_RETRY_LIMIT = 3;
export const CODEX_APP_SERVER_RESUME_COOLDOWN_MS = 60_000;

/** Read-only attachment status. Codes only: never socket paths, tokens, commands or raw diagnostics. */
export interface CodexIntegrationStatus {
  socketPresent: boolean;
  attached: boolean;
  lastError: string | null;
  subscribedThreads: number;
  /**
   * True only while the attached client completed initialize after Hozo explicitly declared
   * capabilities.experimentalApi:true (needed to receive experimental Codex server requests such as
   * item/tool/requestUserInput). Unknown experimental requests are still deferred, never auto-answered.
   */
  experimentalApiDeclared: boolean;
}

/** Read-only snapshot of a thread's runtime status (thread/read or thread/resume response). */
export interface CodexThreadRuntimeSnapshot {
  id: string;
  sessionId?: string;
  cwd?: string;
  status: 'notLoaded' | 'idle' | 'systemError' | 'active';
  activeFlags: string[];
}

export interface CodexThreadSessionResolution {
  threadId?: string;
  reason: 'matched' | 'not_found' | 'ambiguous';
}

export interface CodexAppServerClientFactoryOptions {
  socketPath: string;
  env: NodeJS.ProcessEnv;
  clientInfo: Partial<CodexClientInfo>;
  /** Hozo explicitly opts in so experimental server requests (requestUserInput) can be received. */
  experimentalApi: true;
  unhandledServerRequestPolicy: 'defer';
  requestTimeoutMs: number;
  closeTimeoutMs: number;
  connectTimeoutMs?: number;
  onEvent: (event: CodexNormalizedEvent) => void;
  /** Raw notification observer used only for local turn/thread bookkeeping (never logged). */
  onNotification?: (notification: CodexNotificationContext) => void;
  onProtocolIssue: (issue: CodexProtocolIssue) => void;
  onDiagnostic: (chunk: string) => void;
  onClose: (info: CodexClientCloseInfo) => void;
}

export type CodexAppServerClientFactory = (options: CodexAppServerClientFactoryOptions) => CodexAppServerClient;

export interface CodexAppServerAttacherOptions {
  env?: NodeJS.ProcessEnv;
  socketPath?: string;
  /** Test seam: return a client over an injected fake transport instead of the control socket. */
  createClient?: CodexAppServerClientFactory;
  /** Test seam: override the read-only socket presence probe. */
  probeSocket?: () => boolean;
  onEvent: (event: CodexNormalizedEvent) => void;
  /** Called once when an attached connection is lost unexpectedly (never during explicit stop). */
  onClose?: (info: { state: 'closed' | 'failed'; code?: string }) => void;
  onStatus?: (status: CodexIntegrationStatus) => void;
  clientInfo?: Partial<CodexClientInfo>;
  requestTimeoutMs?: number;
  closeTimeoutMs?: number;
  connectTimeoutMs?: number;
  loadedListPollMs?: number;
  socketProbeMs?: number;
  attachRetryDelaysMs?: number[];
  resumeRetryLimit?: number;
  resumeRetryCooldownMs?: number;
  onProtocolIssue?: (issue: CodexProtocolIssue) => void;
  onDiagnostic?: (chunk: string) => void;
  nowMs?: () => number;
}

function safeErrorCode(error: unknown): string {
  if (error instanceof CodexAppServerError) return error.code;
  return 'codex_attach_failed';
}

/**
 * Attach-only Codex shared app-server bridge. It never starts, stops or restarts the user's Codex
 * daemon, updater or plugins. When the control socket is absent it stays quietly detached (the
 * transcript polling path is unaffected). After attach it runs initialize and polls thread/loaded/list,
 * resuming (subscribing to) every not-yet-subscribed loaded thread with bounded retries.
 * initialize explicitly declares capabilities.experimentalApi:true so the host may deliver
 * experimental server requests (item/tool/requestUserInput) to Hozo; this is not a blanket consent to
 * answer them. No server-request handler is registered: approvals and questions are handled explicitly
 * by the daemon after user input, and unknown experimental requests stay deferred to the source.
 */
export class CodexAppServerAttacher {
  private readonly options: CodexAppServerAttacherOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly socketPath: string;
  private readonly createClient: CodexAppServerClientFactory;
  private readonly retryDelays: number[];
  private readonly pollMs: number;
  private readonly socketProbeMs: number;
  private readonly resumeRetryLimit: number;
  private readonly resumeCooldownMs: number;
  private readonly clientInfo: Partial<CodexClientInfo>;
  private desired = false;
  private stopped = true;
  private generation = 0;
  private client: CodexAppServerClient | undefined;
  private attached = false;
  private connecting = false;
  private socketPresent = false;
  private lastError: string | null = null;
  private experimentalDeclared = false;
  private readonly subscribed = new Set<string>();
  /**
   * Thread cwd captured from a successful thread/resume response (item/tool/requestUserInput params
   * carry no cwd). Used read-only for excludeCwd admission; cleared when the thread is no longer
   * loaded, the connection closes or the attacher stops.
   */
  private readonly threadCwds = new Map<string, string>();
  /** threadId → sessionId observed from a successful thread/resume (only for mapping legacy cards). */
  private readonly threadSessions = new Map<string, string>();
  /** turnIds observed via turn/started or turn/completed notifications, per thread (bounded). */
  private readonly seenTurns = new Map<string, Set<string>>();
  private readonly resumeFailures = new Map<string, { attempts: number; nextAttemptAt: number }>();
  private probeTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private attachAttempt: Promise<void> | undefined;
  /** Barrier for an explicit stop() closing an already-attached client; a restart waits for it. */
  private retiringClient: Promise<void> | undefined;
  private polling = false;
  private retryIndex = 0;

  constructor(options: CodexAppServerAttacherOptions) {
    this.options = options;
    this.env = options.env ?? process.env;
    this.socketPath = options.socketPath ?? codexDaemonControlSocketPath(this.env);
    this.createClient = options.createClient ?? ((clientOptions: CodexAppServerClientFactoryOptions) => {
      const created: CreateCodexDaemonClientOptions = {
        socketPath: clientOptions.socketPath,
        env: clientOptions.env,
        clientInfo: clientOptions.clientInfo,
        experimentalApi: clientOptions.experimentalApi,
        unhandledServerRequestPolicy: 'defer',
        requestTimeoutMs: clientOptions.requestTimeoutMs,
        closeTimeoutMs: clientOptions.closeTimeoutMs,
        ...(clientOptions.connectTimeoutMs !== undefined ? { connectTimeoutMs: clientOptions.connectTimeoutMs } : {}),
        onEvent: clientOptions.onEvent,
        ...(clientOptions.onNotification ? { onNotification: clientOptions.onNotification } : {}),
        onProtocolIssue: clientOptions.onProtocolIssue,
        onDiagnostic: clientOptions.onDiagnostic,
        onClose: clientOptions.onClose,
      };
      return createCodexDaemonClient(created);
    });
    this.retryDelays = (options.attachRetryDelaysMs ?? [...CODEX_APP_SERVER_ATTACH_RETRY_MS])
      .filter((delay) => typeof delay === 'number' && Number.isFinite(delay) && delay >= 0);
    this.pollMs = options.loadedListPollMs ?? CODEX_APP_SERVER_LOADED_POLL_MS;
    this.socketProbeMs = options.socketProbeMs ?? CODEX_APP_SERVER_SOCKET_PROBE_MS;
    this.resumeRetryLimit = Math.max(1, options.resumeRetryLimit ?? CODEX_APP_SERVER_RESUME_RETRY_LIMIT);
    this.resumeCooldownMs = options.resumeRetryCooldownMs ?? CODEX_APP_SERVER_RESUME_COOLDOWN_MS;
    this.clientInfo = options.clientInfo ?? { ...DEFAULT_CODEX_CLIENT_INFO };
  }

  private now(): number { return this.options.nowMs ? this.options.nowMs() : Date.now(); }

  status(): CodexIntegrationStatus {
    return {
      socketPresent: this.socketPresent,
      attached: this.attached,
      lastError: this.lastError,
      subscribedThreads: this.subscribed.size,
      experimentalApiDeclared: this.attached && this.experimentalDeclared === true,
    };
  }

  isAttached(): boolean { return this.attached; }

  /** Last cwd observed for a subscribed thread's thread/resume (undefined when unknown/not loaded). */
  threadCwd(threadId: string): string | undefined {
    return this.threadCwds.get(threadId);
  }

  /** Whether the attacher currently holds a thread/resume subscription for this thread. */
  isThreadSubscribed(threadId: string): boolean {
    return this.subscribed.has(threadId);
  }

  /**
   * Unique threadId whose resumed thread reported this sessionId. Ambiguous or unknown mappings
   * fail closed (reason) and are never guessed from the loaded-thread list.
   */
  resolveThreadIdBySession(sessionId: string): CodexThreadSessionResolution {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { reason: 'not_found' };
    const matches: string[] = [];
    for (const [threadId, sid] of this.threadSessions) if (sid === sessionId) matches.push(threadId);
    if (matches.length === 1) return { threadId: matches[0], reason: 'matched' };
    if (matches.length > 1) return { reason: 'ambiguous' };
    return { reason: 'not_found' };
  }

  /** Snapshot of turn ids already observed for a thread before a new turn/start is sent. */
  knownTurnIds(threadId: string): Set<string> {
    return new Set(this.seenTurns.get(threadId) ?? []);
  }

  private rememberTurn(threadId: string, turnId: string): void {
    if (!threadId || !turnId) return;
    let set = this.seenTurns.get(threadId);
    if (!set) { set = new Set<string>(); this.seenTurns.set(threadId, set); }
    set.add(turnId);
    while (set.size > 200) {
      const oldest = set.values().next().value as string | undefined;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  private trackNotification(notification: CodexNotificationContext): void {
    const method = typeof notification.method === 'string' ? notification.method : '';
    if (method !== 'turn/started' && method !== 'turn/completed') return;
    const params = notification.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return;
    const record = params as Record<string, unknown>;
    const threadId = typeof record.threadId === 'string' ? record.threadId : '';
    const turn = record.turn && typeof record.turn === 'object' && !Array.isArray(record.turn) ? record.turn as Record<string, unknown> : undefined;
    const turnId = turn && typeof turn.id === 'string' ? turn.id : '';
    if (threadId && turnId) this.rememberTurn(threadId, turnId);
  }

  private attachedClient(): CodexAppServerClient {
    const client = this.client;
    if (!client || !this.attached) throw new CodexAppServerError('CLOSED', 'Codex app-server is not attached');
    return client;
  }

  private threadSnapshot(method: string, thread: unknown, expectedThreadId: string): CodexThreadRuntimeSnapshot {
    if (!thread || typeof thread !== 'object' || Array.isArray(thread)) throw new CodexAppServerError('INVALID_RESPONSE', method + ' returned an invalid thread');
    const record = thread as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.length === 0) throw new CodexAppServerError('INVALID_RESPONSE', method + ' thread.id must be a non-empty string');
    if (record.id !== expectedThreadId) throw new CodexAppServerError('INVALID_RESPONSE', method + ' returned a different thread than requested');
    const statusRaw = record.status;
    if (!statusRaw || typeof statusRaw !== 'object' || Array.isArray(statusRaw)) throw new CodexAppServerError('INVALID_RESPONSE', method + ' thread.status is missing');
    const statusRecord = statusRaw as Record<string, unknown>;
    const statusType = statusRecord.type;
    if (statusType !== 'notLoaded' && statusType !== 'idle' && statusType !== 'systemError' && statusType !== 'active') {
      throw new CodexAppServerError('INVALID_RESPONSE', method + ' thread.status.type is unknown');
    }
    let activeFlags: string[] = [];
    if (statusType === 'active') {
      if (!Array.isArray(statusRecord.activeFlags) || statusRecord.activeFlags.some((flag) => typeof flag !== 'string')) {
        throw new CodexAppServerError('INVALID_RESPONSE', method + ' active thread must list activeFlags');
      }
      activeFlags = [...statusRecord.activeFlags] as string[];
    }
    const snapshot: CodexThreadRuntimeSnapshot = { id: record.id, status: statusType, activeFlags };
    if (typeof record.sessionId === 'string' && record.sessionId.length > 0) snapshot.sessionId = record.sessionId;
    if (typeof record.cwd === 'string' && record.cwd.length > 0) snapshot.cwd = record.cwd;
    return snapshot;
  }

  /** Read-only thread metadata/status (thread/read, includeTurns:false). Never resumes or mutates the thread. */
  async threadRead(threadId: string): Promise<CodexThreadRuntimeSnapshot> {
    const client = this.attachedClient();
    const result = await client.threadRead({ threadId, includeTurns: false });
    if (this.client !== client || !this.attached) throw new CodexAppServerError('CLOSED', 'Codex app-server is not attached');
    return this.threadSnapshot('thread/read', result.thread, threadId);
  }

  /**
   * Explicit thread/resume (loading/subscribing an existing thread; never thread/start). Records the
   * thread's sessionId/cwd and marks it subscribed so turn/completed notifications are delivered.
   */
  async threadResume(threadId: string): Promise<CodexThreadRuntimeSnapshot> {
    const client = this.attachedClient();
    const result = await client.threadResume({ threadId, excludeTurns: true });
    if (this.client !== client || !this.attached) throw new CodexAppServerError('CLOSED', 'Codex app-server is not attached');
    const snapshot = this.threadSnapshot('thread/resume', result.thread, threadId);
    const sessionId = typeof result.thread.sessionId === 'string' && result.thread.sessionId.length > 0 ? result.thread.sessionId : snapshot.sessionId;
    if (sessionId) this.threadSessions.set(threadId, sessionId); else this.threadSessions.delete(threadId);
    if (snapshot.cwd !== undefined) this.threadCwds.set(threadId, snapshot.cwd); else this.threadCwds.delete(threadId);
    this.subscribed.add(threadId);
    this.resumeFailures.delete(threadId);
    this.notify();
    return snapshot;
  }

  /**
   * Send one text turn on an already existing thread. The caller must have verified the thread is
   * idle immediately before; turn/start on an active thread adds input to the active turn instead of
   * rejecting, so this method never retries and never steers or queues.
   */
  async turnStart(threadId: string, text: string): Promise<{ turnId: string }> {
    const client = this.attachedClient();
    const result = await client.turnStart({ threadId, input: [{ type: 'text', text }] });
    return { turnId: result.turn.id };
  }

  /** Idempotent start: probes the control socket without blocking the caller. */
  start(): void {
    if (this.desired) return;
    this.desired = true;
    this.stopped = false;
    this.generation += 1;
    this.retryIndex = 0;
    this.lastError = null;
    this.scheduleProbe(0);
    this.notify();
  }

  /** Stop timers and close the attached client/proxy tunnel. Idempotent; never touches the daemon. */
  async stop(): Promise<void> {
    const hadState = this.desired || this.client !== undefined || this.probeTimer !== undefined || this.pollTimer !== undefined || this.attached;
    this.desired = false;
    this.stopped = true;
    this.generation += 1;
    const stopGeneration = this.generation;
    const attemptAtStop = this.attachAttempt;
    this.clearTimers();
    const client = this.client;
    this.client = undefined;
    this.attached = false;
    this.connecting = false;
    this.subscribed.clear();
    this.threadCwds.clear();
    this.threadSessions.clear();
    this.seenTurns.clear();
    this.resumeFailures.clear();
    this.polling = false;
    this.retryIndex = 0;
    if (hadState) this.notify();
    if (client) {
      // Keep the old client as a barrier until close settles. start() may arrive while this close is
      // still pending (e.g. source disabled then re-enabled); no new client may open before the old one is
      // actually closed, even though this.client was cleared synchronously above.
      const retiring = Promise.resolve().then(() => client.close()).catch(() => undefined);
      this.retiringClient = retiring;
      await retiring;
      if (this.retiringClient === retiring) this.retiringClient = undefined;
      this.ensureAttachScheduled();
    }
    if (attemptAtStop) { try { await attemptAtStop; } catch { /* the attempt handles its own failure */ } }
    if (this.generation === stopGeneration) {
      this.connecting = false;
      this.notify();
    } else if (this.desired && !this.stopped) {
      // start() arrived while stop() was closing the previous client/attempt: the old attempt has
      // settled, so make sure a fresh probe is not lost and never run two clients at once.
      this.ensureAttachScheduled();
    }
  }

  /** Explicit approval writeback; only called by the daemon after a user decision. */
  async respondApproval(event: CodexApprovalRequestEvent, decision: CodexSafeApprovalDecision): Promise<void> {
    const client = this.client;
    if (!client || !this.attached) throw new CodexAppServerError('CLOSED', 'Codex app-server is not attached');
    await client.respondApproval(event, decision);
  }

  /** Explicit structured-question writeback; only called by the daemon after a complete user answer batch. */
  async respondUserInput(event: CodexUserInputRequestEvent, answers: CodexUserInputAnswers): Promise<void> {
    const client = this.client;
    if (!client || !this.attached) throw new CodexAppServerError('CLOSED', 'Codex app-server is not attached');
    await client.respondUserInput(event, answers);
  }

  private notify(): void {
    try { this.options.onStatus?.(this.status()); } catch { /* status listeners are best effort */ }
  }

  private clearPollTimer(): void {
    if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = undefined; }
  }

  private clearTimers(): void {
    if (this.probeTimer) { clearTimeout(this.probeTimer); this.probeTimer = undefined; }
    this.clearPollTimer();
  }

  private scheduleProbe(delayMs: number): void {
    if (!this.desired || this.stopped) return;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined;
      void this.probe();
    }, Math.max(0, delayMs));
    this.probeTimer.unref?.();
  }

  private socketDetected(): boolean {
    try {
      if (this.options.probeSocket) return this.options.probeSocket() === true;
      return codexDaemonControlSocketPresent({ socketPath: this.socketPath });
    } catch {
      return false;
    }
  }

  private async probe(): Promise<void> {
    if (!this.desired || this.attached || this.connecting || this.client || this.retiringClient) return;
    const gen = this.generation;
    const present = this.socketDetected();
    if (!this.desired || gen !== this.generation) return;
    const changed = present !== this.socketPresent;
    this.socketPresent = present;
    if (!present) {
      const hadError = this.lastError !== null;
      this.lastError = null;
      this.retryIndex = 0;
      if (changed || hadError) this.notify();
      this.scheduleProbe(this.socketProbeMs);
      return;
    }
    if (changed) this.notify();
    this.attach();
  }

  private attach(): void {
    if (!this.desired || this.attached || this.connecting || this.attachAttempt || this.retiringClient) return;
    const gen = this.generation;
    this.connecting = true;
    this.notify();
    const attempt = (async () => {
      let client: CodexAppServerClient | undefined;
      try {
        const created = this.createClient({
          socketPath: this.socketPath,
          env: this.env,
          clientInfo: this.clientInfo,
          experimentalApi: true,
          unhandledServerRequestPolicy: 'defer',
          requestTimeoutMs: this.options.requestTimeoutMs ?? CODEX_APP_SERVER_REQUEST_TIMEOUT_MS,
          closeTimeoutMs: this.options.closeTimeoutMs ?? CODEX_DAEMON_WS_CLOSE_TIMEOUT_MS,
          ...(this.options.connectTimeoutMs !== undefined ? { connectTimeoutMs: this.options.connectTimeoutMs } : {}),
          onEvent: (event) => {
            if (this.client === client && this.attached && this.desired) this.options.onEvent(event);
          },
          onNotification: (notification) => {
            if (this.client === client && this.attached && this.desired) this.trackNotification(notification);
          },
          onProtocolIssue: (issue) => {
            if (this.client !== client) return;
            this.options.onProtocolIssue?.(issue);
            if (issue.fatal) { this.lastError = 'protocol_' + issue.kind; this.notify(); }
          },
          onDiagnostic: (chunk) => {
            if (this.client === client) this.options.onDiagnostic?.(chunk);
          },
          onClose: (info) => { if (client) this.handleClientClose(client, info); },
        });
        client = created;
        if (!this.desired || gen !== this.generation) { await created.close(); return; }
        this.client = created;
        await created.initialize();
        if (!this.desired || gen !== this.generation || this.client !== created) { await created.close(); return; }
        this.connecting = false;
        this.attached = true;
        this.experimentalDeclared = created.experimentalApiDeclared === true;
        this.lastError = null;
        this.retryIndex = 0;
        this.subscribed.clear();
        this.threadCwds.clear();
        this.threadSessions.clear();
        this.seenTurns.clear();
        this.resumeFailures.clear();
        this.notify();
        this.schedulePoll(0);
      } catch (error) {
        if (client && this.client === client) this.client = undefined;
        this.connecting = false;
        if (client) { try { await client.close(); } catch { /* closing is best effort */ } }
        if (!this.desired || gen !== this.generation) { this.notify(); return; }
        this.attached = false;
        this.lastError = safeErrorCode(error);
        this.notify();
        this.scheduleRetry();
      } finally {
        this.attachAttempt = undefined;
        this.ensureAttachScheduled();
      }
    })();
    this.attachAttempt = attempt;
  }

  /** Invariant: desired && not stopped && not attached && nothing in flight => a probe is scheduled. */
  private ensureAttachScheduled(): void {
    if (!this.desired || this.stopped || this.attached || this.connecting || this.client !== undefined || this.attachAttempt !== undefined || this.retiringClient !== undefined) return;
    if (this.probeTimer) return;
    this.scheduleProbe(0);
  }

  private scheduleRetry(): void {
    if (!this.desired) return;
    if (this.retryIndex < this.retryDelays.length) {
      const delay = this.retryDelays[this.retryIndex] ?? this.socketProbeMs;
      this.retryIndex += 1;
      this.scheduleProbe(delay);
    } else {
      this.retryIndex = 0;
      this.scheduleProbe(this.socketProbeMs);
    }
  }

  private handleClientClose(client: CodexAppServerClient, info: CodexClientCloseInfo): void {
    if (this.client !== client) return;
    this.client = undefined;
    const wasAttached = this.attached;
    this.attached = false;
    this.connecting = false;
    this.experimentalDeclared = false;
    this.clearPollTimer();
    this.subscribed.clear();
    this.threadCwds.clear();
    this.threadSessions.clear();
    this.seenTurns.clear();
    this.resumeFailures.clear();
    this.polling = false;
    if (!wasAttached || !this.desired) { this.notify(); return; }
    const code = info.error ? safeErrorCode(info.error) : 'connection_closed';
    this.lastError = code;
    this.notify();
    try { this.options.onClose?.({ state: info.state, code }); } catch { /* listeners are best effort */ }
    if (this.desired) {
      this.retryIndex = 0;
      this.scheduleProbe(this.retryDelays[0] ?? this.socketProbeMs);
    }
  }

  private schedulePoll(delayMs: number): void {
    if (!this.desired || !this.attached) return;
    this.clearPollTimer();
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      void this.pollLoaded();
    }, Math.max(0, delayMs));
    this.pollTimer.unref?.();
  }

  private async pollLoaded(): Promise<void> {
    const client = this.client;
    if (!this.desired || !this.attached || !client) return;
    if (this.polling) { this.schedulePoll(this.pollMs); return; }
    this.polling = true;
    try {
      const loaded = new Set<string>();
      let cursor: string | null | undefined;
      let pages = 0;
      do {
        const result = await client.threadLoadedList(cursor ? { cursor } : {});
        if (this.client !== client || !this.attached || !this.desired) return;
        for (const id of result.data) loaded.add(id);
        cursor = result.nextCursor ?? undefined;
        pages += 1;
      } while (cursor && pages < 20);
      for (const id of [...this.subscribed]) if (!loaded.has(id)) this.subscribed.delete(id);
      for (const id of [...this.threadCwds.keys()]) if (!loaded.has(id)) this.threadCwds.delete(id);
      for (const id of [...this.threadSessions.keys()]) if (!loaded.has(id)) this.threadSessions.delete(id);
      for (const id of [...this.resumeFailures.keys()]) if (!loaded.has(id)) this.resumeFailures.delete(id);
      for (const threadId of loaded) {
        if (!this.desired || !this.attached || this.client !== client) return;
        if (this.subscribed.has(threadId)) continue;
        const existing = this.resumeFailures.get(threadId);
        if (existing) {
          if (this.now() < existing.nextAttemptAt) continue;
          if (existing.attempts >= this.resumeRetryLimit) existing.attempts = 0;
        }
        try {
          const resumed = await client.threadResume({ threadId });
          if (this.client !== client || !this.attached || !this.desired) return;
          const cwd = resumed && resumed.thread && typeof resumed.thread.cwd === 'string' && resumed.thread.cwd.length > 0
            ? resumed.thread.cwd
            : undefined;
          if (cwd !== undefined) this.threadCwds.set(threadId, cwd);
          else this.threadCwds.delete(threadId);
          const resumedSessionId = resumed && resumed.thread && typeof resumed.thread.sessionId === 'string' && resumed.thread.sessionId.length > 0
            ? resumed.thread.sessionId
            : undefined;
          if (resumedSessionId !== undefined) this.threadSessions.set(threadId, resumedSessionId);
          else this.threadSessions.delete(threadId);
          this.subscribed.add(threadId);
          this.resumeFailures.delete(threadId);
          this.notify();
        } catch (error) {
          if (this.client !== client || !this.desired) return;
          if (error instanceof CodexAppServerError && error.code === 'CLOSED') return;
          const attempts = (existing?.attempts ?? 0) + 1;
          const cooldown = attempts >= this.resumeRetryLimit
            ? this.resumeCooldownMs
            : Math.max(10, Math.min(this.pollMs * attempts, 5_000));
          this.resumeFailures.set(threadId, { attempts, nextAttemptAt: this.now() + cooldown });
        }
      }
    } catch {
      // Transient thread/loaded/list failure (or an unavailable rollout): stay quiet and retry on
      // the next poll; a closed connection is handled by onClose.
    } finally {
      this.polling = false;
      if (this.desired && this.attached && this.client === client) this.schedulePoll(this.pollMs);
    }
  }
}
