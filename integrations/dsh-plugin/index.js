import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const name = 'hozo-attention';
export const inject = ['sessions'];

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function hookConfig() {
  return readJson(join(homedir(), '.hozo', 'hook.json'), null);
}

/**
 * Resolve the DSH home directory (non-empty DSH_HOME wins, else ~/.dsh).
 * Keep in sync with src/attention/adapters/integrations/dsh.ts dshHome() and installDshPlugin.
 */
export function resolveDshHome(env = process.env, home = homedir()) {
  const override = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  return override || join(home, '.dsh');
}

/** Settings file read by the plugin and probed by Hozo's capability matrix. */
export function dshPluginConfigPath(env = process.env, home = homedir()) {
  return join(resolveDshHome(env, home), 'hozo-attention.json');
}

export function pluginConfig(env = process.env, home = homedir()) {
  const raw = readJson(dshPluginConfigPath(env, home), {});
  const cfg = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    excludeCwd: Array.isArray(cfg.excludeCwd) ? cfg.excludeCwd : [],
    excludeSessionIds: Array.isArray(cfg.excludeSessionIds) ? cfg.excludeSessionIds : [],
    /** E1: explicitly opt in before claiming DSH approvals (default off; never shadow DSH's UI silently). */
    approvals: cfg.approvals === true,
    /** E1: separate opt-in for blocking DSH user-questions (default off; timed asks stay native). */
    questions: cfg.questions === true,
    /** R14: explicitly opt in before polling Hozo for user-authored replies (default off). */
    replies: cfg.replies === true,
  };
}

function norm(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function excluded(session, config) {
  const sessionId = String(session?.id ?? '');
  if (sessionId && config.excludeSessionIds.includes(sessionId)) return true;
  const cwd = norm(session?.header?.cwd ?? session?.cwd ?? '');
  if (!cwd) return false;
  return config.excludeCwd.some(item => {
    const prefix = norm(item);
    return prefix.length > 0 && (cwd === prefix || cwd.startsWith(prefix + '/'));
  });
}

function extractText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part && typeof part === 'object' && part.type === 'text')
    .map(part => String(part.text ?? ''))
    .join(' ')
    .trim();
}

async function post(payload, cfg = hookConfig()) {
  if (!cfg || typeof cfg.dsh_url !== 'string' || typeof cfg.token !== 'string') return false;
  try {
    const res = await fetch(cfg.dsh_url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + cfg.token },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(2000),
    });
    return !!(res && res.ok === true);
  } catch {
    // hozo not running; do not disturb the host session
    return false;
  }
}


function approvalEndpoint(cfg) {
  if (typeof cfg.dsh_approval_url === 'string') return cfg.dsh_approval_url;
  if (typeof cfg.dsh_url === 'string') return cfg.dsh_url.replace(/\/hook\/dsh\/?$/, '/hook/dsh/approval');
  return null;
}

function questionEndpoint(cfg) {
  if (typeof cfg.dsh_question_url === 'string') return cfg.dsh_question_url;
  if (typeof cfg.dsh_approval_url === 'string') {
    const derived = cfg.dsh_approval_url.replace(/\/hook\/dsh\/approval\/?$/, '/hook/dsh/question');
    if (derived !== cfg.dsh_approval_url) return derived;
  }
  if (typeof cfg.dsh_url === 'string') return cfg.dsh_url.replace(/\/hook\/dsh\/?$/, '/hook/dsh/question');
  return null;
}

// approval/asked + approval/decided correlate the host request to an ack only after DSH decided it.
const approvalIdByCallId = new Map();
const pendingHostAcks = new Map();
const pendingAskedApprovals = new Map();

/**
 * Bounded retry for idempotent Hozo ack calls (same resolutionId/outcome/feedbackInjected).
 * A lost ack leaves the Hozo resolution submitted until the 30s timeout; a couple of retries
 * recover transient network failures without ever inventing an outcome or retrying the decision.
 */
async function postAckWithRetry(url, token, body, opts = {}) {
  const attempts = Number(opts.attempts) > 0 ? Math.floor(Number(opts.attempts)) : 3;
  const retryDelayMs = Number(opts.retryDelayMs) >= 0 ? Number(opts.retryDelayMs) : 250;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const ack = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      if (ack.ok) return true;
    } catch { /* transient failure: retry within the bounded attempts */ }
    if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, retryDelayMs * (attempt + 1)));
  }
  return false;
}

async function postHostAck(p) {
  return postAckWithRetry(
    p.url,
    p.token,
    { resolutionId: p.resolutionId, outcome: p.outcome, ...(p.feedbackInjected === true ? { feedbackInjected: true } : {}) },
    { attempts: 3, retryDelayMs: 250 },
  );
}

/** Apply a DSH session event to the host-ack correlation state; exported for tests. */
function noteApprovalSessionEvent(event, session) {
  const data = event?.data ?? {};
  if (event?.type === 'approval/asked') {
    if (data.id == null) return;
    const id = String(data.id);
    pendingAskedApprovals.set(id, { id, callId: data.callId == null ? undefined : String(data.callId), sessionId: String(session?.id ?? event?.sessionId ?? data.sessionId ?? ''), toolName: String(data.toolName ?? ''), claimed: false });
    if (data.callId != null) approvalIdByCallId.set(String(data.callId), id);
    return;
  }
  if (event?.type === 'approval/decided') {
    const id = String(data.id);
    const asked = pendingAskedApprovals.get(id);
    if (asked?.callId) approvalIdByCallId.delete(asked.callId);
    pendingAskedApprovals.delete(id);
    const p = pendingHostAcks.get(id);
    if (p) {
      pendingHostAcks.delete(id);
      if (String(data.outcome) === p.outcome) void postHostAck(p);
    }
  }
}

/** E1: answer DSH approval/request via Hozo when the user explicitly enabled it. */
async function answerApproval(request, next, opts = {}) {
  const cfg = opts.pluginConfig ?? pluginConfig();
  if (cfg.approvals !== true) return next();
  const session = request?.agent?.session ?? null;
  if (!session) return next();
  if (excluded(session, cfg)) return next();
  if (request?.signal?.aborted) return 'cancelled';
  const hook = opts.hookConfig ?? hookConfig();
  const url = hook && approvalEndpoint(hook);
  if (!hook || typeof hook.token !== 'string' || !url) return next();
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 5 * 60_000;
  const payload = {
    kind: 'approval_request',
    timeout_ms: timeoutMs,
    request_id: randomUUID(),
    session_id: String(session?.id ?? 'unknown'),
    cwd: String(session?.header?.cwd ?? session?.cwd ?? ''),
    agent_id: request?.agent?.id == null ? '' : String(request.agent.id),
    tool_name: String(request?.toolName ?? 'unknown'),
    call_id: request?.callId == null ? undefined : String(request.callId),
    reason: typeof request?.reason === 'string' ? request.reason : (request?.displayReason?.en ?? ''),
    // Only advertise the narrow M10 feedback capability when this host can inject model-facing context.
    ...(typeof request?.agent?.inject === 'function' ? { m10_feedback: true } : {}),
  };
  const ac = new AbortController();
  let fallbackFired = false;
  // The server owns the deadline timer (Timeouts are recorded as resolution.status=timeout).
  // This client fallback only guards a dead/unresponsive server: it gives the normal response time to arrive.
  const timer = setTimeout(() => { fallbackFired = true; ac.abort(); }, timeoutMs + 5000);
  const onAbort = () => ac.abort();
  if (request?.signal) request.signal.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + hook.token },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.handled !== true) return next();
    const outcome = data.outcome;
    let feedbackInjected = false;
    if (typeof data.m10Feedback === 'string' && data.m10Feedback) {
      // M10 feedback is only valid with a rejected action, never an allow. Fail closed to the native UI
      // when the host cannot inject it; never claim the outcome/ack without the injection.
      if (outcome !== 'rejected' || typeof request?.agent?.inject !== 'function') return next();
      try {
        // DSH Agent.inject takes an identified user message (id + role:'user' + content blocks + source);
        // a bare {content, source} fails the session replay validation and would not reach the model.
        const message = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: data.m10Feedback }], source: { kind: 'hozo-attention-m10' } };
        await request.agent.inject(message);
        feedbackInjected = true;
      } catch {
        return next();
      }
    }
    if (outcome === 'allowed-once' || outcome === 'rejected' || outcome === 'cancelled' || outcome === 'unavailable') {
      // Hozo success waits for host approval/decided; use callId→approvalId if DSH exposed it.
      if (typeof data.resolutionId === 'string' && typeof data.ackUrl === 'string') {
        let approvalId = request?.callId == null ? undefined : approvalIdByCallId.get(String(request.callId));
        if (!approvalId && request?.callId == null) {
          const sid = String(session?.id ?? '');
          const tool = String(request?.toolName ?? 'unknown');
          const candidates = [...pendingAskedApprovals.values()].filter(a => !a.callId && !a.claimed && a.sessionId === sid && a.toolName === tool);
          // Ambiguous overlapping no-callId approvals must fail closed (no ack) rather than reuse one asked.
          if (candidates.length === 1) { candidates[0].claimed = true; approvalId = candidates[0].id; }
        }
        const ack = { url: new URL(data.ackUrl, url).toString(), token: hook.token, resolutionId: data.resolutionId, outcome, ...(feedbackInjected ? { feedbackInjected: true } : {}) };
        // Host approval/decided is the only trigger that may ack. Without an asked correlation, stay pending/timeout.
        if (approvalId) pendingHostAcks.set(approvalId, ack);
      }
      return outcome;
    }
    return 'unavailable';
  } catch {
    if (request?.signal?.aborted) return 'cancelled';
    if (fallbackFired) return 'unavailable';
    return next();
  } finally {
    clearTimeout(timer);
    if (request?.signal) request.signal.removeEventListener('abort', onAbort);
  }
}

export { answerApproval, noteApprovalSessionEvent };

const BLOCKING_QUESTION_INTENTS = new Set(['approval', 'plan-review']);

/** Keep only the protocol fields this slice can present and answer; malformed asks fall back to DSH. */
function questionItems(request) {
  const questions = request?.questions;
  if (!Array.isArray(questions) || questions.length === 0) return null;
  const ids = new Set();
  const out = [];
  for (const q of questions) {
    if (!q || typeof q !== 'object') return null;
    if (typeof q.id !== 'string' || q.id.length === 0) return null;
    if (typeof q.question !== 'string' || q.question.length === 0) return null;
    if (ids.has(q.id)) return null;
    ids.add(q.id);
    if (q.intent && typeof q.intent === 'object' && BLOCKING_QUESTION_INTENTS.has(q.intent.kind)) return null;
    const item = { id: q.id, question: q.question };
    if (typeof q.header === 'string') item.header = q.header;
    if (typeof q.detail === 'string') item.detail = q.detail;
    if (q.options !== undefined) {
      if (!Array.isArray(q.options)) return null;
      const labels = new Set();
      item.options = [];
      for (const option of q.options) {
        if (!option || typeof option !== 'object' || typeof option.label !== 'string' || option.label.length === 0) return null;
        if (labels.has(option.label)) return null;
        labels.add(option.label);
        const clean = { label: option.label };
        if (typeof option.description === 'string') clean.description = option.description;
        item.options.push(clean);
      }
      if (item.options.length === 0) delete item.options;
    }
    if (q.multiSelect === true) item.multiSelect = true;
    out.push(item);
  }
  return out;
}

/** E1: answer a blocking DSH user-questions/request via Hozo when explicitly enabled. */
async function answerQuestion(request, next, opts = {}) {
  const cfg = opts.pluginConfig ?? pluginConfig();
  if (cfg.questions !== true) return next();
  // Only the blocking ask() request (`wait` absent) is claimed. Timed asks carry a wait
  // and stay with DSH's native UI so the agent keeps its foreground wait behaviour.
  if (request?.wait !== undefined) return next();
  if (!request?.agent || !request.agent.session) return next();
  const session = request.agent.session;
  if (excluded(session, cfg)) return next();
  const questions = questionItems(request);
  if (!questions) return next();
  if (request?.signal?.aborted) return next();
  const hook = opts.hookConfig ?? hookConfig();
  const url = hook && questionEndpoint(hook);
  if (!hook || typeof hook.token !== 'string' || !url) return next();
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 120_000;
  const payload = {
    kind: 'question_request',
    timeout_ms: timeoutMs,
    request_id: randomUUID(),
    session_id: String(session?.id ?? 'unknown'),
    cwd: String(session?.header?.cwd ?? session?.cwd ?? ''),
    agent_id: request.agent.id == null ? '' : String(request.agent.id),
    questions,
  };
  const ac = new AbortController();
  // The server owns the deadline timer and records timeout. This client fallback only
  // guards an unresponsive server; cancel/timeout/error all fall back to the native UI.
  const timer = setTimeout(() => ac.abort(), timeoutMs + 5000);
  const onAbort = () => ac.abort();
  if (request.signal) request.signal.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + hook.token },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.handled !== true || !Array.isArray(data.answers)) return next();
    if (data.answers.length !== questions.length) return next();
    const byId = new Map();
    for (const raw of data.answers) {
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || byId.has(raw.id)) return next();
      if (!Array.isArray(raw.selected) || raw.selected.some(value => typeof value !== 'string')) return next();
      if (raw.custom !== undefined && typeof raw.custom !== 'string') return next();
      byId.set(raw.id, raw);
    }
    const answers = [];
    for (const question of questions) {
      const raw = byId.get(question.id);
      if (!raw) return next();
      const answer = { id: question.id, selected: [...raw.selected] };
      if (typeof raw.custom === 'string' && raw.custom.length > 0) answer.custom = raw.custom;
      answers.push(answer);
    }
    if (byId.size !== questions.length) return next();
    if (request?.signal?.aborted) return next();
    // Acknowledge only after the plugin has accepted/validated this exact answer batch.
    if (typeof data.resolutionId === 'string' && data.resolutionId) {
      const ackUrl = typeof data.ackUrl === 'string' ? new URL(data.ackUrl, url).toString() : url.replace(/\/hook\/dsh\/question\/?$/, '/hook/dsh/question/ack');
      try {
        await postAckWithRetry(ackUrl, hook.token, { resolutionId: data.resolutionId, outcome: 'answered' }, { attempts: 2, retryDelayMs: 200 });
      } catch {
        // The source got the answers; without an ack Hozo will remain submitted/timeout, never falsely succeeded.
      }
    }
    return { answers };
  } catch {
    return next();
  } finally {
    clearTimeout(timer);
    if (request.signal) request.signal.removeEventListener('abort', onAbort);
  }
}

export { answerQuestion };

function replyNextUrl(cfg) {
  return cfg && typeof cfg.dsh_reply_next_url === 'string' && cfg.dsh_reply_next_url ? cfg.dsh_reply_next_url : null;
}

function replyAckUrl(cfg) {
  return cfg && typeof cfg.dsh_reply_ack_url === 'string' && cfg.dsh_reply_ack_url ? cfg.dsh_reply_ack_url : null;
}

const REPLY_POLL_INTERVAL_MS = 1500;
const REPLY_PROMPT_TIMEOUT_MS = 30000;
const REPLY_MAX_TEXT = 4000;

/** Validate one job from Hozo's reply outbox before it can reach sessionController.prompt. */
function validReplyJob(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return null;
  if (typeof job.requestId !== 'string' || job.requestId.trim().length === 0) return null;
  if (typeof job.sessionId !== 'string' || job.sessionId.trim().length === 0) return null;
  if (typeof job.text !== 'string' || job.text.trim().length === 0 || Array.from(job.text).length > REPLY_MAX_TEXT) return null;
  if (job.mode !== undefined && job.mode !== 'queue') return null;
  return { requestId: job.requestId, sessionId: job.sessionId, text: job.text, mode: 'queue' };
}

async function handleReplyJob(ctx, raw, cfg, sessionFor) {
  const job = validReplyJob(raw);
  if (!job) {
    const requestId = raw && typeof raw.requestId === 'string' && raw.requestId ? raw.requestId : null;
    return requestId ? { requestId, state: 'rejected', code: 'invalid_job', message: 'invalid reply job' } : null;
  }
  try {
    const session = typeof sessionFor === 'function' ? sessionFor(job.sessionId) : undefined;
    // Cold/unavailable header means excludeCwd cannot be verified. Fail closed rather than prompt an excluded session.
    if (!session) {
      if (Array.isArray(cfg.excludeSessionIds) && cfg.excludeSessionIds.includes(job.sessionId)) {
        return { requestId: job.requestId, state: 'rejected', code: 'excluded', message: 'session excluded by hozo-attention config' };
      }
      return { requestId: job.requestId, state: 'rejected', code: 'session_unverified', message: 'no DSH session header available to verify exclusions' };
    }
    if (excluded(session, cfg)) return { requestId: job.requestId, state: 'rejected', code: 'excluded', message: 'session excluded by hozo-attention config' };
    const value = await ctx.sessionController.prompt({
      requestId: job.requestId,
      sessionId: job.sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: job.text }],
    }, AbortSignal.timeout(REPLY_PROMPT_TIMEOUT_MS));
    if (value && value.accepted === true) return { requestId: job.requestId, state: 'accepted' };
    return { requestId: job.requestId, state: 'rejected', code: 'not_accepted', message: 'DSH did not accept the prompt' };
  } catch (error) {
    return {
      requestId: job.requestId,
      state: 'rejected',
      code: typeof error?.code === 'string' ? error.code : 'unknown',
      message: String(error?.message ?? error).slice(0, 500),
    };
  }
}

/** One poll cycle: fetch bearer-protected jobs, call public sessionController.prompt, then ack. */
async function pollRepliesOnce(ctx, options = {}) {
  const cfg = options.pluginConfig ?? pluginConfig();
  if (cfg.replies !== true) return 0;
  const hook = options.hookConfig ?? hookConfig();
  const token = hook && typeof hook.token === 'string' ? hook.token : '';
  const nextUrl = replyNextUrl(hook);
  const ackUrl = replyAckUrl(hook);
  if (!token || !nextUrl || !ackUrl) return 0;
  const res = await fetch(nextUrl, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) return 0;
  const data = await res.json().catch(() => null);
  const jobs = data && Array.isArray(data.jobs) ? data.jobs : [];
  for (const raw of jobs) {
    const ack = await handleReplyJob(ctx, raw, cfg, options.sessionFor);
    if (!ack) continue;
    try {
      await fetch(ackUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(ack),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // Hozo keeps the job submitted and redelivers the same requestId; prompt() is idempotent on it.
    }
  }
  return jobs.length;
}

/** Poll until the returned disposer is called (Cordis disposes the child effect on unload). */
function startReplyPoller(ctx, options = {}) {
  let stopped = false;
  let timer;
  const interval = Number(options.replyPollIntervalMs) > 0 ? Number(options.replyPollIntervalMs) : REPLY_POLL_INTERVAL_MS;
  const sleep = (ms) => new Promise(resolve => {
    timer = setTimeout(resolve, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  void (async () => {
    while (!stopped) {
      let handled = 0;
      try { handled = await pollRepliesOnce(ctx, options); } catch { /* Hozo offline: keep the host session undisturbed. */ }
      if (stopped) break;
      await sleep(handled > 0 ? 50 : interval);
    }
  })();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

export { pollRepliesOnce, startReplyPoller, validReplyJob };

export function apply(ctx, options = {}) {
  const lastText = new Map();
  const replyRpcBySession = new Map();
  // F4: turn_end with reply rpc ids is retried on a failed POST so completion evidence is not lost.
  const turnEndTimers = new Set();
  const turnEndAbort = new AbortController();
  const retryDelays = Array.isArray(options.turnEndRetryDelaysMs) && options.turnEndRetryDelaysMs.length > 0
    ? options.turnEndRetryDelaysMs.map((ms) => Number(ms)).filter((ms) => Number.isFinite(ms) && ms >= 0)
    : [750, 1500, 3000, 5000, 10000, 20000, 30000, 30000, 30000];
  const waitTurnEndRetry = (ms) => new Promise((resolve) => {
    if (turnEndAbort.signal.aborted) { resolve(); return; }
    const timer = setTimeout(() => { turnEndTimers.delete(timer); resolve(); }, ms);
    turnEndTimers.add(timer);
    if (typeof timer.unref === 'function') timer.unref();
    turnEndAbort.signal.addEventListener('abort', () => { clearTimeout(timer); turnEndTimers.delete(timer); resolve(); }, { once: true });
  });
  async function postTurnEndWithRetry(payload, cfg, replyIds) {
    if (await post(payload, cfg)) return true;
    if (!replyIds.length || turnEndAbort.signal.aborted) return false;
    for (const ms of retryDelays) {
      if (turnEndAbort.signal.aborted) return false;
      await waitTurnEndRetry(ms);
      if (turnEndAbort.signal.aborted) return false;
      if (await post(payload, cfg)) return true;
    }
    return false;
  }

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event !== 'object') return;
    if (excluded(session, options.pluginConfig ?? pluginConfig())) return;

    const sessionId = String(session?.id ?? 'unknown');
    const cwd = String(session?.header?.cwd ?? session?.cwd ?? '');
    const data = event.data ?? {};

    if (event.type === 'user/message') {
      const rpcId = data?.source?.rpcId;
      if (typeof rpcId === 'string' && rpcId.length > 0) {
        let ids = replyRpcBySession.get(sessionId);
        if (!ids) replyRpcBySession.set(sessionId, ids = new Set());
        ids.add(rpcId);
      }
      return;
    }

    if (event.type === 'approval/asked' || event.type === 'approval/decided') {
      noteApprovalSessionEvent(event, session);
      return;
    }

    if (event.type === 'assistant/message') {
      const text = extractText(data.message);
      if (text && typeof data.turn === 'number') lastText.set(sessionId + ':' + data.turn, text);
      return;
    }

    if (event.type === 'turn/end') {
      const key = sessionId + ':' + data.turn;
      const text = lastText.get(key) ?? '';
      lastText.delete(key);
      const replyRequestIds = [...(replyRpcBySession.get(sessionId) ?? [])];
      replyRpcBySession.delete(sessionId);
      void postTurnEndWithRetry({ kind: 'turn_end', session_id: sessionId, cwd, turn: data.turn, reason: data.reason, text, reply_request_ids: replyRequestIds }, options.hookConfig ?? hookConfig(), replyRequestIds);
      return;
    }

    if (event.type === 'tool/call') {
      const tool = String(data.name ?? '');
      // E1: ask_user_question is owned by the dedicated user-questions path (or DSH's
      // native UI when Hozo is off/falls back); never emit a duplicate generic card for it.
      if (/ask_user_question/i.test(tool)) return;
      if (/approval|permission|confirm|ask_user/i.test(tool)) {
        void post({ kind: 'tool_call', session_id: sessionId, cwd, turn: data.turn, tool, arguments: data.arguments }, options.hookConfig ?? hookConfig());
      }
    }
  });
  // E1: only opt-in (pluginConfig().approvals === true) claims approval requests.
  // Prepend: DSH Web's api-remotes registers an approval answerer earlier and first-registered is outermost.
  // Without prepend the remote UI's pending prompt would never call next() until the user acts there.
  ctx.on('approval/request', async (request, next) => {
    return await answerApproval(request, next, options);
  }, { prepend: true });
  // E1: separate opt-in (pluginConfig().questions === true) claims only blocking asks.
  ctx.on('user-questions/request', async (request, next) => {
    return await answerQuestion(request, next, options);
  }, { prepend: true });

  // R14: keep the existing sessions-only loading for non-Web profiles. Only when the public
  // sessionController service is available do we start the opt-in Hozo→DSH reply poller.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionController'], (replyCtx) => {
      const replyOptions = {
        ...options,
        sessionFor: (id) => {
          try { return typeof ctx.sessions?.get === 'function' ? ctx.sessions.get(id) : undefined; } catch { return undefined; }
        },
      };
      const stop = startReplyPoller(replyCtx, replyOptions);
      if (typeof replyCtx.effect === 'function') replyCtx.effect(() => stop);
      else if (typeof ctx.effect === 'function') ctx.effect(() => stop);
    });
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      turnEndAbort.abort();
      for (const timer of turnEndTimers) clearTimeout(timer);
      turnEndTimers.clear();
    });
  }
}
