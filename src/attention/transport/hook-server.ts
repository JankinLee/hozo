import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

export interface HookApprovalResult {
  handled: boolean;
  outcome?: string;
  /** Present when the source must acknowledge that it accepted the answer. */
  resolutionId?: string;
  ackUrl?: string;
  /** Narrow M10 return feedback for the updated DSH plugin to inject into the waiting agent. */
  m10Feedback?: string;
}

/** E1: one answer item returned to DSH ask_user_question. */
export interface HookQuestionAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
}

export interface HookQuestionResult {
  handled: boolean;
  outcome?: string;
  /** Complete answer batch; absent on timeout / cancel / unavailable. */
  answers?: HookQuestionAnswerItem[];
  resolutionId?: string;
  ackUrl?: string;
  error?: string;
  /** Internal: invoked only after the HTTP response has been written. Never serialized. */
  __hozoAfterDelivered?: () => void;
}

export interface HookServerOptions {
  token: string;
  /** Claude hook: return a response body to send, or void for the default {ok:true}. PermissionRequest can wait. */
  onClaude: (payload: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  onDsh?: (payload: Record<string, unknown>) => Promise<void> | void;
  /** DSH approval/request answerer: hold until Hozo has a decision. */
  onDshApproval?: (payload: Record<string, unknown>, signal: AbortSignal) => Promise<HookApprovalResult> | HookApprovalResult;
  onDshApprovalAck?: (payload: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  /** DSH user-questions delivery ack: source accepted the answers, only now may we commit succeeded. */
  onDshQuestionAck?: (payload: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  /** E1 DSH user-questions/request answerer: hold until Hozo has a complete answer batch. */
  onDshQuestion?: (payload: Record<string, unknown>, signal: AbortSignal) => Promise<HookQuestionResult> | HookQuestionResult;
  /** R14: DSH host plugin polls this for user-authored reply jobs (one replyId = one DSH requestId). */
  onDshReplyNext?: () => Promise<{ jobs: Array<{ requestId: string; sessionId: string; text: string; mode: 'queue' }> }> | { jobs: Array<{ requestId: string; sessionId: string; text: string; mode: 'queue' }> };
  /** R14: DSH host plugin acknowledges prompt acceptance/rejection. accepted is not completion. */
  onDshReplyAck?: (payload: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  host?: string;
  port?: number;
}

export interface HookServerHandle {
  server: Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}

const MAX_BODY = 1_000_000;

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}


/** Send a hook response and call the internal success hook only after Node confirms response completion (finish), never after a closed/aborted socket. */
function respondThenDelivered(res: ServerResponse, status: number, body: unknown, after: (() => void) | undefined): Promise<void> {
  if (res.writableEnded || res.destroyed) return Promise.resolve();
  return new Promise<void>(resolve => {
    let done = false;
    const cleanup = () => { res.off('finish', onFinish); res.off('close', onClose); };
    const settle = (finished: boolean) => {
      if (done) return; done = true; cleanup();
      if (finished && after) { try { after(); } catch (error) { console.error('[hook-server] after-delivered error: ' + (error as Error).message); } }
      resolve();
    };
    const onFinish = () => settle(true);
    const onClose = () => settle(res.writableFinished);
    res.once('finish', onFinish);
    res.once('close', onClose);
    try { json(res, status, body); } catch (error) { console.error('[hook-server] response write error: ' + (error as Error).message); settle(false); }
  });
}
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const expected = 'Bearer ' + token;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function startHookServer(opts: HookServerOptions): Promise<HookServerHandle> {
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      json(res, 200, { ok: true });
      return;
    }
    if (req.method === 'POST' && req.url === '/hook/dsh' && opts.onDsh) {
      if (!authorized(req, opts.token)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const raw = await readBody(req);
        const payload = JSON.parse(raw) as Record<string, unknown>;
        await opts.onDsh(payload);
        json(res, 200, { ok: true });
      } catch (error) {
        json(res, 400, { error: (error as Error).message });
      }
      return;
    }
    if (req.method === 'POST' && req.url === '/hook/dsh/approval' && opts.onDshApproval) {
      if (!authorized(req, opts.token)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const raw = await readBody(req);
        const payload = JSON.parse(raw) as Record<string, unknown>;
        const abort = new AbortController();
        res.once('close', () => { if (!res.writableEnded) abort.abort(); });
        const result = await opts.onDshApproval(payload, abort.signal);
        if (!res.writableEnded) json(res, 200, result);
      } catch (error) {
        if (!res.writableEnded) json(res, 400, { error: (error as Error).message });
      }
      return;
    }
    if (req.method === 'POST' && req.url === '/hook/dsh/approval/ack' && opts.onDshApprovalAck) {
      if (!authorized(req, opts.token)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const payload = JSON.parse(await readBody(req)) as Record<string, unknown>;
        const result = await opts.onDshApprovalAck(payload);
        json(res, result.ok ? 200 : 409, result);
      } catch (error) {
        json(res, 400, { error: (error as Error).message });
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/hook/dsh/question/ack' && opts.onDshQuestionAck) {
      if (!authorized(req, opts.token)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const payload = JSON.parse(await readBody(req)) as Record<string, unknown>;
        const result = await opts.onDshQuestionAck(payload);
        json(res, result.ok ? 200 : 409, result);
      } catch (error) {
        json(res, 400, { error: (error as Error).message });
      }
      return;
    }
    if (req.method === 'POST' && req.url === '/hook/dsh/question' && opts.onDshQuestion) {
      if (!authorized(req, opts.token)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const raw = await readBody(req);
        const payload = JSON.parse(raw) as Record<string, unknown>;
        const abort = new AbortController();
        res.once('close', () => { if (!res.writableEnded) abort.abort(); });
        const result = await opts.onDshQuestion(payload, abort.signal);
        let afterDelivered: (() => void) | undefined;
        if (result && typeof result.__hozoAfterDelivered === 'function') {
          afterDelivered = result.__hozoAfterDelivered;
          delete result.__hozoAfterDelivered;
        }
        await respondThenDelivered(res, 200, result, afterDelivered);
      } catch (error) {
        if (!res.writableEnded) json(res, 400, { error: (error as Error).message });
      }
      return;
    }

    if (req.method === 'GET' && req.url === '/hook/dsh/replies/next' && opts.onDshReplyNext) {
      if (!authorized(req, opts.token)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        json(res, 200, await opts.onDshReplyNext());
      } catch (error) {
        json(res, 500, { error: (error as Error).message });
      }
      return;
    }
    if (req.method === 'POST' && req.url === '/hook/dsh/replies/ack' && opts.onDshReplyAck) {
      if (!authorized(req, opts.token)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const payload = JSON.parse(await readBody(req)) as Record<string, unknown>;
        const result = await opts.onDshReplyAck(payload);
        json(res, result.ok ? 200 : 409, result);
      } catch (error) {
        json(res, 400, { error: (error as Error).message });
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/hook/claude') {
      if (!authorized(req, opts.token)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const raw = await readBody(req);
        const payload = JSON.parse(raw) as Record<string, unknown>;
        const abort = new AbortController();
        res.once('close', () => { if (!res.writableEnded) abort.abort(); });
        const result = await opts.onClaude(payload, abort.signal);
        let afterDelivered: (() => void) | undefined;
        if (result && typeof (result as any).__hozoAfterDelivered === 'function') {
          afterDelivered = (result as any).__hozoAfterDelivered;
          delete (result as any).__hozoAfterDelivered;
        }
        await respondThenDelivered(res, 200, result ?? { ok: true }, afterDelivered);
      } catch (error) {
        if (!res.writableEnded) json(res, 400, { error: (error as Error).message });
      }
      return;
    }
    json(res, 404, { error: 'not found' });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', () => resolve());
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    server,
    port,
    url: 'http://127.0.0.1:' + port + '/hook/claude',
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}
