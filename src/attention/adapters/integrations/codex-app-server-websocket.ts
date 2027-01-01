/**
 * Codex app-server local control-socket WebSocket transport (internal foundation).
 *
 * This module is NOT wired into the Hozo daemon, UI, ledger or capability matrix. It provides a
 * CodexTransport over the shared app-server control socket (AF_UNIX, WebSocket over HTTP Upgrade).
 * The direct connector dials the UDS with net.connect({path}) (POSIX default, and injectable for
 * tests). Because Node's net local domain on Windows is named-pipe based and cannot dial an
 * AF_UNIX socket, the Windows default connector spawns `codex app-server proxy --sock <path>` and
 * uses its stdio strictly as a raw byte tunnel: this module still performs the WebSocket HTTP
 * Upgrade handshake and frame handling itself. Neither connector starts/stops/restarts a daemon;
 * the proxy child is a short-lived tunnel terminated by close().
 *
 * Wire rules implemented here: client-to-server frames are masked (random mask per frame, text
 * opcode only, 7/16/64-bit payload lengths); server-to-client frames must be unmasked and may be
 * text, binary or continuation fragments with ping/pong/close control frames interleaved. UTF-8
 * decoding is fatal, payloads are capped by maxMessageChars, no extension (permessage-deflate)
 * or subprotocol is requested, and any protocol violation fails the transport closed.
 *
 * JSONL mapping: one inbound WebSocket message becomes one `text + "\n"` chunk so the existing
 * CodexJsonlFramer/CodexAppServerClient can be reused unchanged. Inbound JSON text must not
 * contain a raw CR/LF (JSON string values are escaped on the wire) so one message stays one JSONL
 * line. Outbound write(data) accepts exactly one JSONL line with an optional trailing LF/CRLF;
 * empty lines, multi-line payloads, embedded/lone CR and over-limit messages are refused and fail
 * the transport closed (nothing is silently split into several frames).
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { connect as nodeNetConnect, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Duplex } from 'node:stream';
import { TextDecoder } from 'node:util';
import {
  CODEX_APP_SERVER_MAX_LINE_CHARS,
  CodexAppServerClient,
  CodexAppServerError,
  resolveCodexExe,
  type CodexAppServerClientOptions,
  type CodexSpawnFn,
  type CodexStdioSpawnOptions,
  type CodexTransport,
  type CodexTransportCloseInfo,
  type CodexTransportCloseOptions,
} from './codex-app-server.js';

export const CODEX_DAEMON_CONTROL_SOCKET_DIR = 'app-server-control';
export const CODEX_DAEMON_CONTROL_SOCKET_FILE = 'app-server-control.sock';
export const CODEX_DAEMON_WS_CONNECT_TIMEOUT_MS = 5_000;
export const CODEX_DAEMON_WS_CLOSE_TIMEOUT_MS = 1_000;
export const CODEX_DAEMON_WS_MAX_HTTP_HEADER_BYTES = 16 * 1024;

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Resolve the Codex app-server control socket path from the environment: a non-empty (trimmed)
 * CODEX_HOME wins, otherwise ~/.codex. The trailing app-server-control/app-server-control.sock
 * layout is Codex 0.179.0's default control socket layout.
 */
export function codexDaemonControlSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.CODEX_HOME;
  const override = typeof raw === 'string' ? raw.trim() : '';
  const codexHome = override.length > 0 ? override : join(homedir(), '.codex');
  return join(codexHome, CODEX_DAEMON_CONTROL_SOCKET_DIR, CODEX_DAEMON_CONTROL_SOCKET_FILE);
}

export interface CodexDaemonSocketProbeOptions {
  socketPath?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Read-only presence probe for the shared app-server control socket. Uses a directory-entry scan
 * (not stat/existsSync) because on Windows Node cannot stat an AF_UNIX socket path (EACCES).
 * Presence never means attached; it only says the local daemon created the socket entry.
 */
export function codexDaemonControlSocketPresent(options: CodexDaemonSocketProbeOptions = {}): boolean {
  const socketPath = options.socketPath ?? codexDaemonControlSocketPath(options.env ?? process.env);
  try {
    return readdirSync(dirname(socketPath)).includes(basename(socketPath));
  } catch {
    return false;
  }
}

export type CodexNetConnectFn = (socketPath: string) => Socket;

export type CodexDaemonConnectorKind = 'auto' | 'direct' | 'proxy';

export interface CodexDaemonWebSocketTransportOptions {
  /** Defaults to codexDaemonControlSocketPath(env). */
  socketPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Covers socket connect + HTTP Upgrade + response headers. */
  connectTimeoutMs?: number;
  /** Grace period for the close frame / socket shutdown before destroy; also bounds the remote-close echo teardown. */
  closeTimeoutMs?: number;
  /** Maximum inbound/outbound JSON message length in UTF-16 code units (matches CodexJsonlFramer's maxLineChars). */
  maxMessageChars?: number;
  maxHttpHeaderBytes?: number;
  /**
   * Byte-stream connector. 'auto' (default): direct net.connect({path}) on POSIX and `codex app-server
   * proxy --sock <socketPath>` on win32 (Node's net local domain there is named-pipe based and cannot
   * dial an AF_UNIX socket). The proxy is used ONLY as a raw byte tunnel; this module still performs
   * the WebSocket handshake and framing itself. 'direct' forces net.connect, 'proxy' forces the proxy.
   */
  connector?: CodexDaemonConnectorKind;
  /** Codex CLI executable used by the proxy connector (defaults to resolveCodexExe(merged env)). */
  exe?: string;
  /** Injectable spawn for the proxy connector; defaults to child_process.spawn with shell:false. */
  spawnFn?: CodexSpawnFn;
  /** Injectable direct socket factory for tests; when set (and connector is not 'proxy') the direct connector is used. */
  netConnect?: CodexNetConnectFn;
}

export interface CreateCodexDaemonClientOptions extends CodexDaemonWebSocketTransportOptions, CodexAppServerClientOptions {}

function positiveIntOption(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new CodexAppServerError('INVALID_OPTIONS', name + ' must be a positive finite number');
  }
  const rounded = Math.floor(value);
  if (rounded <= 0) throw new CodexAppServerError('INVALID_OPTIONS', name + ' must be at least 1');
  return rounded;
}

function closePayload(code: number): Buffer {
  const payload = Buffer.allocUnsafe(2);
  payload.writeUInt16BE(code, 0);
  return payload;
}

/** Close codes that are legal on the wire (RFC 6455 + common registered codes; 1004/1005/1006/1015 and reserved ranges are not). */
function isValidWireCloseCode(code: number): boolean {
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
}

function buildClientFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.allocUnsafe(6);
    header[1] = 0x80 | length;
  } else if (length <= 0xffff) {
    header = Buffer.allocUnsafe(8);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(14);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  const mask = randomBytes(4);
  const maskOffset = header.length - 4;
  mask.copy(header, maskOffset);
  const masked = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, masked], header.length + length);
}

function socketErrorFor(error: Error, duringHandshake: boolean): CodexAppServerError {
  const code = typeof (error as NodeJS.ErrnoException).code === 'string' ? (error as NodeJS.ErrnoException).code : '';
  if (code === 'ENOENT') return new CodexAppServerError('WS_SOCKET_MISSING', 'Codex app-server control socket was not found');
  if (code === 'ECONNREFUSED') return new CodexAppServerError('WS_CONNECT_REFUSED', 'Codex app-server control socket refused the connection');
  if (code === 'EACCES' || code === 'EPERM') return new CodexAppServerError('WS_CONNECT_ACCESS_DENIED', 'access to the Codex app-server control socket was denied');
  if (duringHandshake) return new CodexAppServerError('WS_CONNECT_FAILED', 'could not connect to the Codex app-server control socket');
  return new CodexAppServerError('WS_TRANSPORT_ERROR', 'Codex app-server WebSocket transport error');
}

/** Validate the HTTP Upgrade response. Returns a safe problem description (never header values) or undefined. */
function validateUpgradeResponse(block: Buffer, expectedAccept: string): string | undefined {
  if (block.length === 0) return 'empty WebSocket upgrade response';
  const lines = block.toString('latin1').split('\r\n');
  for (const line of lines) {
    if (line.length === 0) return 'malformed WebSocket upgrade response headers';
    for (let i = 0; i < line.length; i += 1) {
      const code = line.charCodeAt(i);
      if (code !== 0x09 && (code < 0x20 || code > 0x7e)) return 'invalid character in WebSocket upgrade response headers';
    }
  }
  const status = lines[0];
  const statusMatch = /^HTTP\/1\.1 (\d{3})(?: .*)?$/.exec(status);
  if (!statusMatch) {
    const generic = /^HTTP\/\d(?:\.\d)? (\d{3})(?: .*)?$/.exec(status);
    if (generic && generic[1] !== '101') return 'WebSocket upgrade was rejected with HTTP status ' + generic[1];
    return 'invalid HTTP status line in WebSocket upgrade response';
  }
  if (statusMatch[1] !== '101') return 'WebSocket upgrade was rejected with HTTP status ' + statusMatch[1];
  const headers = new Map<string, string[]>();
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) return 'malformed WebSocket upgrade response header';
    const name = line.slice(0, colon);
    if (!HEADER_NAME_RE.test(name)) return 'invalid WebSocket upgrade response header name';
    const value = line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, '');
    const key = name.toLowerCase();
    const existing = headers.get(key);
    if (existing) existing.push(value); else headers.set(key, [value]);
  }
  const upgrade = headers.get('upgrade');
  if (!upgrade) return 'missing Upgrade header in WebSocket upgrade response';
  const upgradeTokens = upgrade.flatMap((value) => value.split(',').map((token) => token.trim().toLowerCase()).filter((token) => token.length > 0));
  if (upgradeTokens.length !== 1 || upgradeTokens[0] !== 'websocket') return 'invalid Upgrade header in WebSocket upgrade response';
  const connection = headers.get('connection');
  if (!connection) return 'missing Connection header in WebSocket upgrade response';
  const connectionTokens = connection.flatMap((value) => value.split(',').map((token) => token.trim().toLowerCase()).filter((token) => token.length > 0));
  if (!connectionTokens.includes('upgrade')) return 'invalid Connection header in WebSocket upgrade response';
  const accept = headers.get('sec-websocket-accept');
  if (!accept || accept.length !== 1 || accept[0] !== expectedAccept) return 'invalid Sec-WebSocket-Accept header in WebSocket upgrade response';
  if (headers.has('sec-websocket-extensions')) return 'server selected a WebSocket extension that was not requested';
  if (headers.has('sec-websocket-protocol')) return 'server selected a WebSocket subprotocol that was not requested';
  return undefined;
}

interface PendingWrite {
  frame: Buffer;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface CodexProxyByteStream {
  readonly stream: Duplex;
  onStderr(handler: (chunk: string) => void): () => void;
}

/**
 * Bridge a spawned `codex app-server proxy --sock <path>` child's stdio into a duplex byte stream.
 * The proxy is a raw byte tunnel only: nothing on its stdout is parsed here beyond framing bytes;
 * diagnostics stay on stderr. Destroying the duplex ends proxy stdin, terminates the child
 * (SIGTERM/kill, then SIGKILL on timeout) and only calls back once the child has exited or the
 * force-kill timeout elapsed, so transport.close() cannot resolve while the proxy is still alive.
 */
function createCodexProxyByteStream(params: {
  exe: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  spawnFn: CodexSpawnFn;
  killWaitMs?: number;
}): CodexProxyByteStream {
  const killWaitMs = params.killWaitMs ?? 500;
  const spawnOptions: CodexStdioSpawnOptions = {
    env: params.env,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(process.platform !== 'win32' ? { detached: true } : {}),
  };
  const child: ChildProcess = params.spawnFn(params.exe, params.args, spawnOptions);
  const stderrHandlers = new Set<(chunk: string) => void>();
  let exited = false;
  let destroying = false;
  let stdoutEndTimer: NodeJS.Timeout | undefined;
  let stream: Duplex;

  stream = new Duplex({
    allowHalfOpen: false,
    emitClose: true,
    read() { /* proxy stdout is pushed below */ },
    write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || !stdin.writable) {
        callback(new CodexAppServerError('WS_WRITE_FAILED', 'Codex app-server proxy input is not writable'));
        return;
      }
      try {
        stdin.write(chunk, (writeError?: Error | null) => { callback(writeError ?? undefined); });
      } catch {
        callback(new CodexAppServerError('WS_WRITE_FAILED', 'failed to write to the Codex app-server proxy'));
      }
    },
    final(callback: (error?: Error | null) => void) {
      try { child.stdin?.end(); } catch { /* already closed */ }
      callback();
    },
    destroy(error: Error | null, callback: (error?: Error | null) => void) {
      destroying = true;
      if (stdoutEndTimer) { clearTimeout(stdoutEndTimer); stdoutEndTimer = undefined; }
      try { child.stdin?.end(); } catch { /* already closed */ }
      if (exited) { callback(error); return; }
      let finished = false;
      let forceTimer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (forceTimer) { clearTimeout(forceTimer); forceTimer = undefined; }
        callback(error);
      };
      const onDone = () => {
        child.removeListener('exit', onDone);
        child.removeListener('close', onDone);
        finish();
      };
      child.once('exit', onDone);
      child.once('close', onDone);
      try { child.kill(); } catch { /* already gone */ }
      forceTimer = setTimeout(() => {
        forceTimer = undefined;
        if (finished) return;
        if (exited) { finish(); return; }
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        const finalTimer = setTimeout(finish, 200);
        finalTimer.unref?.();
      }, killWaitMs);
      forceTimer.unref?.();
    },
  });

  child.once('exit', () => { exited = true; });
  child.once('error', () => {
    try { stream.destroy(new CodexAppServerError('WS_PROXY_START_FAILED', 'could not start the Codex app-server proxy')); } catch { /* already destroyed */ }
  });
  child.once('close', (code: number | null) => {
    exited = true;
    if (stdoutEndTimer) { clearTimeout(stdoutEndTimer); stdoutEndTimer = undefined; }
    if (stream.destroyed || destroying) return;
    if (code !== null && code !== 0) {
      try { stream.destroy(new CodexAppServerError('WS_PROXY_EXITED', 'Codex app-server proxy exited before the WebSocket connection was closed')); } catch { /* already destroyed */ }
    } else {
      try { stream.push(null); } catch { /* readable side already ended */ }
    }
  });
  child.stdout?.on('data', (chunk: Buffer | string) => {
    if (stream.destroyed) return;
    stream.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  });
  child.stdout?.once('end', () => {
    // Wait briefly for the child 'close' event so a non-zero proxy exit can be reported as such;
    // a child that closes stdout but stays alive still produces EOF after this grace period.
    if (stream.destroyed || stdoutEndTimer) return;
    stdoutEndTimer = setTimeout(() => {
      stdoutEndTimer = undefined;
      if (!stream.destroyed) { try { stream.push(null); } catch { /* already ended */ } }
    }, 250);
    stdoutEndTimer.unref?.();
  });
  child.stdout?.on('error', () => {
    if (!stream.destroyed) {
      try { stream.destroy(new CodexAppServerError('WS_TRANSPORT_ERROR', 'Codex app-server proxy output failed')); } catch { /* already destroyed */ }
    }
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    for (const handler of [...stderrHandlers]) {
      try { handler(text); } catch { /* diagnostics must not break the transport */ }
    }
  });
  child.stderr?.on('error', () => { /* diagnostics only */ });
  child.stdin?.on('error', () => { /* surfaced through write callbacks; never an unhandled error */ });

  return {
    stream,
    onStderr(handler) {
      stderrHandlers.add(handler);
      return () => { stderrHandlers.delete(handler); };
    },
  };
}

/**
 * Create a fail-closed CodexTransport backed by a local WebSocket (UDS by default). The direct
 * connector owns only its socket; the proxy connector additionally owns the short-lived proxy
 * child and terminates it on close. It never starts, stops or restarts an app-server/daemon.
 * Writes issued before the HTTP Upgrade completes are queued in order and rejected if the
 * handshake fails.
 */
export function createCodexDaemonWebSocketTransport(options: CodexDaemonWebSocketTransportOptions = {}): CodexTransport {
  const env = options.env ?? process.env;
  const socketPath = options.socketPath ?? codexDaemonControlSocketPath(env);
  if (typeof socketPath !== 'string' || socketPath.length === 0) {
    throw new CodexAppServerError('INVALID_OPTIONS', 'socketPath must be a non-empty string');
  }
  const connectTimeoutMs = positiveIntOption('connectTimeoutMs', options.connectTimeoutMs, CODEX_DAEMON_WS_CONNECT_TIMEOUT_MS);
  const closeTimeoutMs = positiveIntOption('closeTimeoutMs', options.closeTimeoutMs, CODEX_DAEMON_WS_CLOSE_TIMEOUT_MS);
  const maxMessageChars = positiveIntOption('maxMessageChars', options.maxMessageChars, CODEX_APP_SERVER_MAX_LINE_CHARS);
  const maxHttpHeaderBytes = positiveIntOption('maxHttpHeaderBytes', options.maxHttpHeaderBytes, CODEX_DAEMON_WS_MAX_HTTP_HEADER_BYTES);
  const connector: 'direct' | 'proxy' = options.connector && options.connector !== 'auto'
    ? options.connector
    : (options.netConnect ? 'direct' : process.platform === 'win32' ? 'proxy' : 'direct');
  // Valid UTF-8 never needs more than 3 bytes per UTF-16 code unit, so this bounds buffering early.
  const maxMessageBytes = maxMessageChars <= Math.floor(Number.MAX_SAFE_INTEGER / 3) ? maxMessageChars * 3 : Number.MAX_SAFE_INTEGER;

  const dataHandlers = new Set<(chunk: string | Uint8Array) => void>();
  const closeHandlers = new Set<(info: CodexTransportCloseInfo) => void>();
  const stderrHandlers = new Set<(chunk: string) => void>();
  const pendingWrites: PendingWrite[] = [];
  const waiters = new Set<() => void>();
  const decoder = new TextDecoder('utf-8', { fatal: true });

  let phase: 'connecting' | 'open' | 'closing' | 'closed' | 'failed' = 'connecting';
  let socket: Socket | undefined;
  let socketClosed = false;
  let handshakeDone = false;
  let handshakeStarted = false;
  let handshakeBuffer: Buffer = Buffer.alloc(0);
  let requestKey: string | undefined;
  let rx: Buffer = Buffer.alloc(0);
  let fragment: { opcode: number; chunks: Buffer[]; bytes: number } | undefined;
  let closeNotified = false;
  let closeFrameSent = false;
  let remoteCloseReceived = false;
  let localCloseRequested = false;
  let connectTimer: NodeJS.Timeout | undefined;
  let remoteCloseTimer: NodeJS.Timeout | undefined;
  let closePromise: Promise<void> | undefined;

  function wakeWaiters(): void {
    for (const waiter of [...waiters]) {
      try { waiter(); } catch { /* waiters never throw */ }
    }
  }

  function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
    if (predicate()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const waiter = () => {
        if (settled || !predicate()) return;
        settled = true;
        clearTimeout(timer);
        waiters.delete(waiter);
        resolve();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        waiters.delete(waiter);
        resolve();
      }, Math.max(0, timeoutMs));
      waiters.add(waiter);
    });
  }

  function clearConnectTimer(): void {
    if (!connectTimer) return;
    clearTimeout(connectTimer);
    connectTimer = undefined;
  }

  function notifyCloseOnce(info: CodexTransportCloseInfo): void {
    if (closeNotified) return;
    closeNotified = true;
    phase = info.reason === 'error' ? 'failed' : 'closed';
    clearConnectTimer();
    const pending = pendingWrites.splice(0);
    const pendingError = info.error ?? new CodexAppServerError('TRANSPORT_CLOSED', 'Codex app-server WebSocket transport is closed');
    for (const entry of pending) {
      try { entry.reject(pendingError); } catch { /* rejections are the caller's concern */ }
    }
    wakeWaiters();
    for (const handler of [...closeHandlers]) {
      try { handler(info); } catch { /* consumer errors must not break the transport */ }
    }
  }

  function fail(error: Error): void {
    if (closeNotified) return;
    phase = 'failed';
    notifyCloseOnce({ reason: 'error', error });
    try { if (socket && !socket.destroyed) socket.destroy(); } catch { /* already gone */ }
  }

  function sendControlFrame(opcode: number, payload: Buffer): void {
    if (!handshakeDone || closeNotified || !socket || socket.destroyed || !socket.writable) return;
    let frame: Buffer;
    try { frame = buildClientFrame(opcode, payload); } catch { return; }
    try {
      socket.write(frame, (writeError?: Error | null) => {
        if (writeError && !closeNotified) fail(new CodexAppServerError('WS_WRITE_FAILED', 'failed to write a WebSocket control frame'));
      });
    } catch {
      if (!closeNotified) fail(new CodexAppServerError('WS_WRITE_FAILED', 'failed to write a WebSocket control frame'));
    }
  }

  function protocolFail(message: string): void {
    if (closeNotified) return;
    const error = new CodexAppServerError('WS_PROTOCOL_ERROR', message);
    if (handshakeDone && !closeFrameSent) {
      closeFrameSent = true;
      sendControlFrame(OP_CLOSE, closePayload(1002));
    }
    fail(error);
  }

  function handshakeFail(message: string): void {
    if (closeNotified) return;
    fail(new CodexAppServerError('WS_HANDSHAKE_FAILED', message));
  }

  function scheduleRemoteCloseDestroy(): void {
    if (remoteCloseTimer) return;
    remoteCloseTimer = setTimeout(() => {
      remoteCloseTimer = undefined;
      if (!socketClosed) { try { socket?.destroy(); } catch { /* already gone */ } }
    }, closeTimeoutMs);
    remoteCloseTimer.unref?.();
  }

  function completeInboundMessage(chunks: Buffer[], bytes: number): void {
    const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytes);
    let text: string;
    try {
      text = decoder.decode(data);
    } catch {
      fail(new CodexAppServerError('WS_INVALID_UTF8', 'inbound WebSocket message is not valid UTF-8'));
      return;
    }
    if (text.length > maxMessageChars) {
      fail(new CodexAppServerError('WS_MESSAGE_TOO_LARGE', 'inbound WebSocket message exceeds the configured maximum of ' + maxMessageChars + ' characters'));
      return;
    }
    if (text.length === 0) {
      protocolFail('inbound WebSocket message is empty');
      return;
    }
    if (text.includes('\n') || text.includes('\r')) {
      protocolFail('inbound WebSocket message contains a raw line break and cannot be framed as one JSONL line');
      return;
    }
    for (const handler of [...dataHandlers]) {
      try { handler(text + '\n'); } catch { /* consumer errors must not break the transport */ }
    }
  }

  function handleCloseFrame(payload: Buffer): void {
    if (payload.length === 1) {
      protocolFail('inbound WebSocket close frame has an invalid payload');
      return;
    }
    if (payload.length >= 2) {
      const code = payload.readUInt16BE(0);
      if (!isValidWireCloseCode(code)) {
        protocolFail('inbound WebSocket close frame has an invalid status code');
        return;
      }
      if (payload.length > 2) {
        try { decoder.decode(payload.subarray(2)); }
        catch { protocolFail('inbound WebSocket close frame reason is not valid UTF-8'); return; }
      }
    }
    remoteCloseReceived = true;
    if (!closeFrameSent) {
      closeFrameSent = true;
      sendControlFrame(OP_CLOSE, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0));
    }
    notifyCloseOnce({ reason: 'closed' });
    try { socket?.end(); } catch { /* ignore */ }
    scheduleRemoteCloseDestroy();
  }

  function handleInboundFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === OP_CLOSE) { handleCloseFrame(payload); return; }
    if (opcode === OP_PING) {
      if (!closeFrameSent && phase === 'open') sendControlFrame(OP_PONG, payload);
      return;
    }
    if (opcode === OP_PONG) return;
    // Data frames that arrive after we sent a close frame are ignored; the peer should only echo close.
    if (phase === 'closing') return;
    if (opcode === OP_TEXT || opcode === OP_BINARY) {
      if (fin) completeInboundMessage([payload], payload.length);
      else fragment = { opcode, chunks: [payload], bytes: payload.length };
      return;
    }
    // Continuation (validated by the frame parser: a fragment must be active).
    if (!fragment) { protocolFail('inbound WebSocket continuation frame has no message to continue'); return; }
    fragment.chunks.push(payload);
    fragment.bytes += payload.length;
    if (fin) {
      const finished = fragment;
      fragment = undefined;
      completeInboundMessage(finished.chunks, finished.bytes);
    }
  }

  function feedFrames(): void {
    while (!closeNotified) {
      if (rx.length < 2) return;
      const first = rx[0];
      const second = rx[1];
      if ((first & 0x70) !== 0) { protocolFail('inbound WebSocket frame set reserved bits'); return; }
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      if ((second & 0x80) !== 0) { protocolFail('inbound WebSocket frame from the server must not be masked'); return; }
      const lengthCode = second & 0x7f;
      const isControl = (opcode & 0x08) !== 0;
      if (opcode !== OP_CONTINUATION && opcode !== OP_TEXT && opcode !== OP_BINARY && opcode !== OP_CLOSE && opcode !== OP_PING && opcode !== OP_PONG) {
        protocolFail('inbound WebSocket frame uses an unknown opcode');
        return;
      }
      if (isControl) {
        if (!fin) { protocolFail('inbound WebSocket control frame must not be fragmented'); return; }
        if (lengthCode > 125) { protocolFail('inbound WebSocket control frame payload is too large'); return; }
      }
      let payloadLength = lengthCode;
      let offset = 2;
      if (!isControl && lengthCode === 126) {
        if (rx.length < 4) return;
        payloadLength = rx.readUInt16BE(2);
        if (payloadLength < 126) { protocolFail('inbound WebSocket frame used a non-minimal payload length'); return; }
        offset = 4;
      } else if (!isControl && lengthCode === 127) {
        if (rx.length < 10) return;
        const extended = rx.readBigUInt64BE(2);
        if (extended > BigInt(Number.MAX_SAFE_INTEGER)) { protocolFail('inbound WebSocket frame payload length is not supported'); return; }
        if (extended < 65536n) { protocolFail('inbound WebSocket frame used a non-minimal payload length'); return; }
        payloadLength = Number(extended);
        offset = 10;
      }
      if (!isControl) {
        if (opcode === OP_CONTINUATION) {
          if (!fragment) { protocolFail('inbound WebSocket continuation frame has no message to continue'); return; }
          if (fragment.bytes + payloadLength > maxMessageBytes) {
            fail(new CodexAppServerError('WS_MESSAGE_TOO_LARGE', 'inbound WebSocket message exceeds the configured maximum of ' + maxMessageChars + ' characters'));
            return;
          }
        } else {
          if (fragment) { protocolFail('inbound WebSocket data frame arrived while a fragmented message was in progress'); return; }
          if (payloadLength > maxMessageBytes) {
            fail(new CodexAppServerError('WS_MESSAGE_TOO_LARGE', 'inbound WebSocket message exceeds the configured maximum of ' + maxMessageChars + ' characters'));
            return;
          }
        }
      }
      if (rx.length < offset + payloadLength) return;
      const payload = Buffer.from(rx.subarray(offset, offset + payloadLength));
      rx = rx.subarray(offset + payloadLength);
      handleInboundFrame(fin, opcode, payload);
      if (closeNotified) return;
    }
  }

  function consumeSocketData(data: Buffer): void {
    if (!handshakeDone) {
      handshakeBuffer = handshakeBuffer.length === 0 ? Buffer.from(data) : Buffer.concat([handshakeBuffer, data]);
      const terminator = handshakeBuffer.indexOf('\r\n\r\n');
      if (terminator < 0) {
        if (handshakeBuffer.length > maxHttpHeaderBytes) {
          handshakeFail('WebSocket upgrade response headers exceed the configured limit');
        }
        return;
      }
      const headerLength = terminator + 4;
      if (headerLength > maxHttpHeaderBytes) {
        handshakeFail('WebSocket upgrade response headers exceed the configured limit');
        return;
      }
      const block = Buffer.from(handshakeBuffer.subarray(0, terminator));
      const leftover = Buffer.from(handshakeBuffer.subarray(headerLength));
      handshakeBuffer = Buffer.alloc(0);
      const expectedAccept = createHash('sha1').update((requestKey ?? '') + WS_GUID).digest('base64');
      const problem = validateUpgradeResponse(block, expectedAccept);
      if (problem) { handshakeFail(problem); return; }
      handshakeDone = true;
      phase = 'open';
      clearConnectTimer();
      if (leftover.length > 0) {
        rx = leftover;
        feedFrames();
        if (closeNotified) return;
      }
      flushPendingWrites();
      return;
    }
    rx = rx.length === 0 ? Buffer.from(data) : Buffer.concat([rx, data]);
    feedFrames();
  }

  function onSocketData(chunk: Buffer | string): void {
    if (closeNotified) return;
    try {
      consumeSocketData(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    } catch {
      protocolFail('failed to process an inbound WebSocket frame');
    }
  }

  function onSocketError(error: Error): void {
    if (closeNotified) return;
    if (localCloseRequested) {
      notifyCloseOnce({ reason: 'closed' });
      try { socket?.destroy(); } catch { /* ignore */ }
      return;
    }
    if (error instanceof CodexAppServerError) { fail(error); return; }
    fail(socketErrorFor(error, !handshakeDone));
  }

  function onSocketEnd(): void {
    if (closeNotified) return;
    if (localCloseRequested) { notifyCloseOnce({ reason: 'closed' }); return; }
    fail(new CodexAppServerError('WS_UNEXPECTED_EOF', handshakeDone
      ? 'Codex app-server WebSocket connection ended without a close frame'
      : 'Codex app-server connection ended during the WebSocket handshake'));
  }

  function onSocketClose(): void {
    socketClosed = true;
    if (remoteCloseTimer) { clearTimeout(remoteCloseTimer); remoteCloseTimer = undefined; }
    wakeWaiters();
    if (closeNotified) return;
    if (localCloseRequested) { notifyCloseOnce({ reason: 'closed' }); return; }
    fail(new CodexAppServerError('WS_UNEXPECTED_EOF', handshakeDone
      ? 'Codex app-server WebSocket connection closed unexpectedly'
      : 'Codex app-server connection closed during the WebSocket handshake'));
  }

  function startHandshake(): void {
    if (handshakeStarted || closeNotified || handshakeDone || localCloseRequested) return;
    if (!socket || socket.destroyed) {
      fail(new CodexAppServerError('WS_CONNECT_FAILED', 'could not connect to the Codex app-server control socket'));
      return;
    }
    handshakeStarted = true;
    requestKey = randomBytes(16).toString('base64');
    const request = 'GET / HTTP/1.1\r\n'
      + 'Host: localhost\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + 'Sec-WebSocket-Key: ' + requestKey + '\r\n'
      + 'Sec-WebSocket-Version: 13\r\n'
      + '\r\n';
    try {
      socket.write(request, (writeError?: Error | null) => {
        if (!writeError || closeNotified) return;
        if (handshakeDone) fail(new CodexAppServerError('WS_TRANSPORT_ERROR', 'failed to write the WebSocket upgrade request'));
        else handshakeFail('failed to send the WebSocket upgrade request');
      });
    } catch {
      handshakeFail('failed to send the WebSocket upgrade request');
    }
  }

  function sendFrame(frame: Buffer, resolve: () => void, reject: (error: Error) => void): void {
    if (!socket || socket.destroyed || !socket.writable) {
      const error = new CodexAppServerError('WS_WRITE_FAILED', 'Codex app-server WebSocket is not writable');
      reject(error);
      if (!closeNotified) fail(error);
      return;
    }
    try {
      socket.write(frame, (writeError?: Error | null) => {
        if (writeError) {
          const error = new CodexAppServerError('WS_WRITE_FAILED', 'failed to write a WebSocket frame');
          reject(error);
          if (!closeNotified) fail(error);
          return;
        }
        resolve();
      });
    } catch {
      const error = new CodexAppServerError('WS_WRITE_FAILED', 'failed to write a WebSocket frame');
      reject(error);
      if (!closeNotified) fail(error);
    }
  }

  function flushPendingWrites(): void {
    while (pendingWrites.length > 0 && !closeNotified) {
      const entry = pendingWrites.shift()!;
      sendFrame(entry.frame, entry.resolve, entry.reject);
    }
  }

  function write(data: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (closeNotified || phase === 'closing' || phase === 'closed' || phase === 'failed') {
        reject(new CodexAppServerError('TRANSPORT_CLOSED', 'Codex app-server WebSocket transport is closed'));
        return;
      }
      if (typeof data !== 'string') {
        const error = new CodexAppServerError('WS_INVALID_WRITE', 'WebSocket writes must be strings');
        reject(error);
        fail(error);
        return;
      }
      let line = data;
      if (line.endsWith('\n')) {
        line = line.slice(0, -1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
      }
      if (line.length === 0 || line.includes('\n') || line.includes('\r')) {
        const error = new CodexAppServerError('WS_INVALID_WRITE', 'each WebSocket write must be exactly one non-empty JSONL line; multi-line writes are refused');
        reject(error);
        fail(error);
        return;
      }
      if (line.length > maxMessageChars) {
        const error = new CodexAppServerError('WS_MESSAGE_TOO_LARGE', 'outbound WebSocket message exceeds the configured maximum of ' + maxMessageChars + ' characters');
        reject(error);
        fail(error);
        return;
      }
      let frame: Buffer;
      try {
        frame = buildClientFrame(OP_TEXT, Buffer.from(line, 'utf8'));
      } catch {
        const error = new CodexAppServerError('WS_WRITE_FAILED', 'could not encode an outbound WebSocket message');
        reject(error);
        fail(error);
        return;
      }
      if (phase === 'open') sendFrame(frame, resolve, reject);
      else pendingWrites.push({ frame, resolve, reject });
    });
  }

  async function performClose(closeOptions?: CodexTransportCloseOptions): Promise<void> {
    const requested = closeOptions?.timeoutMs;
    const timeoutMs = typeof requested === 'number' && Number.isFinite(requested) && requested >= 0 ? Math.floor(requested) : closeTimeoutMs;
    if (closeNotified) {
      if (!socketClosed && socket && !socket.destroyed) {
        try { socket.end(); } catch { /* ignore */ }
        await waitFor(() => socketClosed, Math.min(Math.max(timeoutMs, 200), 500));
        if (!socketClosed) {
          try { socket.destroy(); } catch { /* ignore */ }
          await waitFor(() => socketClosed, Math.min(Math.max(timeoutMs, 200), 1000));
        }
      }
      return;
    }
    localCloseRequested = true;
    if (phase === 'connecting' || !handshakeDone) {
      phase = 'closing';
      clearConnectTimer();
      try { socket?.destroy(); } catch { /* ignore */ }
      await waitFor(() => socketClosed, timeoutMs);
      notifyCloseOnce({ reason: 'closed' });
      return;
    }
    phase = 'closing';
    if (!closeFrameSent) {
      closeFrameSent = true;
      sendControlFrame(OP_CLOSE, closePayload(1000));
    }
    if (!remoteCloseReceived && !socketClosed) await waitFor(() => remoteCloseReceived || socketClosed, timeoutMs);
    if (!socketClosed) await waitFor(() => socketClosed, Math.min(timeoutMs, 200));
    if (!socketClosed) {
      try { socket?.destroy(); } catch { /* ignore */ }
      await waitFor(() => socketClosed, Math.min(Math.max(timeoutMs, 200), 1000));
    }
    notifyCloseOnce({ reason: 'closed' });
  }

  function close(closeOptions?: CodexTransportCloseOptions): Promise<void> {
    if (closePromise) return closePromise;
    closePromise = performClose(closeOptions);
    return closePromise;
  }

  let startupError: CodexAppServerError | undefined;
  let proxyStderrSource: ((handler: (chunk: string) => void) => () => void) | undefined;
  if (connector === 'direct') {
    const connectFn: CodexNetConnectFn = options.netConnect ?? ((path) => nodeNetConnect({ path }));
    try {
      socket = connectFn(socketPath);
    } catch {
      startupError = new CodexAppServerError('WS_CONNECT_FAILED', 'could not connect to the Codex app-server control socket');
    }
  } else {
    try {
      const mergedEnv: NodeJS.ProcessEnv = options.env ? { ...process.env, ...options.env } : { ...process.env };
      const exe = options.exe ?? resolveCodexExe(mergedEnv);
      const spawnFn: CodexSpawnFn = options.spawnFn ?? ((command, argv, spawnOptions) => nodeSpawn(command, argv, spawnOptions));
      // The proxy only tunnels raw bytes between its stdio and the UDS control socket. WebSocket
      // handshake and frame handling stay in this module; proxy stdout is never fed to JSONL framing.
      const bridge = createCodexProxyByteStream({
        exe,
        args: ['app-server', 'proxy', '--sock', socketPath],
        env: mergedEnv,
        spawnFn,
      });
      socket = bridge.stream as unknown as Socket;
      proxyStderrSource = bridge.onStderr;
    } catch (error) {
      startupError = error instanceof CodexAppServerError
        ? error
        : new CodexAppServerError('WS_CONNECT_FAILED', 'could not start the Codex app-server proxy');
    }
  }
  if (proxyStderrSource) {
    proxyStderrSource((chunk) => {
      for (const handler of [...stderrHandlers]) {
        try { handler(chunk); } catch { /* diagnostics must not break the transport */ }
      }
    });
  }

  connectTimer = setTimeout(() => {
    connectTimer = undefined;
    if (closeNotified || handshakeDone) return;
    fail(new CodexAppServerError('WS_CONNECT_TIMEOUT', 'timed out connecting to the Codex app-server control socket or completing the WebSocket handshake'));
  }, connectTimeoutMs);
  connectTimer.unref?.();

  if (socket) {
    socket.once('connect', startHandshake);
    socket.on('data', onSocketData);
    socket.on('error', onSocketError);
    socket.on('end', onSocketEnd);
    socket.on('close', onSocketClose);
    // Sockets returned by net.connect are still connecting here; an already-open injected socket
    // (or a plain Duplex in tests) has no pending connect event, so start on the next microtask.
    if ((socket as Socket & { connecting?: boolean }).connecting !== true) {
      queueMicrotask(() => {
        if (closeNotified || localCloseRequested) return;
        try { startHandshake(); } catch { handshakeFail('failed to start the WebSocket handshake'); }
      });
    }
  } else {
    const error = startupError ?? new CodexAppServerError('WS_CONNECT_FAILED', 'could not connect to the Codex app-server control socket');
    queueMicrotask(() => { if (!closeNotified) fail(error); });
  }

  return {
    write,
    onData(handler) {
      dataHandlers.add(handler);
      return () => { dataHandlers.delete(handler); };
    },
    onClose(handler) {
      closeHandlers.add(handler);
      return () => { closeHandlers.delete(handler); };
    },
    onStderr(handler) {
      stderrHandlers.add(handler);
      return () => { stderrHandlers.delete(handler); };
    },
    close,
  };
}

/**
 * Wrap the control-socket WebSocket transport in the existing CodexAppServerClient. experimentalApi
 * defaults to false (only an explicit true opts in); the client therefore refuses unknown server
 * requests and never auto-accepts approvals. The caller owns close() and the socket connection.
 */
export function createCodexDaemonClient(options: CreateCodexDaemonClientOptions = {}): CodexAppServerClient {
  const {
    socketPath, env, connectTimeoutMs, closeTimeoutMs, maxMessageChars, maxHttpHeaderBytes,
    connector, exe, spawnFn, netConnect, ...clientOptions
  } = options;
  const transport = createCodexDaemonWebSocketTransport({
    ...(socketPath !== undefined ? { socketPath } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
    ...(closeTimeoutMs !== undefined ? { closeTimeoutMs } : {}),
    ...(maxMessageChars !== undefined ? { maxMessageChars } : {}),
    ...(maxHttpHeaderBytes !== undefined ? { maxHttpHeaderBytes } : {}),
    ...(connector !== undefined ? { connector } : {}),
    ...(exe !== undefined ? { exe } : {}),
    ...(spawnFn !== undefined ? { spawnFn } : {}),
    ...(netConnect !== undefined ? { netConnect } : {}),
  });
  return new CodexAppServerClient(transport, { experimentalApi: false, ...clientOptions });
}
