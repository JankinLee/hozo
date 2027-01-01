import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import {
  codexDaemonControlSocketPath,
  createCodexDaemonClient,
  createCodexDaemonWebSocketTransport,
  type CodexDaemonWebSocketTransportOptions,
} from './codex-app-server-websocket.js';
import {
  CodexAppServerError,
  type CodexProtocolIssue,
  type CodexSpawnFn,
  type CodexStdioSpawnOptions,
  type CodexTransport,
  type CodexTransportCloseInfo,
} from './codex-app-server.js';

/**
 * Unit coverage for the Codex control-socket WebSocket transport. Most tests inject an in-memory
 * Duplex as the byte stream (no OS socket, no server, no process), which exercises the exact
 * handshake/frame state machine deterministically and works on every platform. The proxy tests
 * spawn a small Node helper that behaves like the raw byte tunnel plus a minimal WS endpoint, so
 * the real spawn/stdin/stdout/stderr/close path is exercised without a Codex daemon.
 */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PROXY_HELPER = readFileSync(new URL('./fixtures/codex-websocket-proxy-helper.cjs', import.meta.url), 'utf8');

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function waitUntil(what: string, condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (condition()) return;
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + what);
    await delay(2);
  }
}

function closePayload(code: number): Buffer {
  const payload = Buffer.allocUnsafe(2);
  payload.writeUInt16BE(code, 0);
  return payload;
}

interface ServerFrameOptions {
  fin?: boolean;
  rsv?: number;
  masked?: boolean;
  lengthEncoding?: 'auto' | '16' | '64';
  declaredLength?: number | bigint;
}

function serverFrame(opcode: number, payload: Buffer | string, options: ServerFrameOptions = {}): Buffer {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const fin = options.fin !== false;
  const masked = options.masked === true;
  if (options.declaredLength !== undefined) {
    const header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0) | (options.rsv ?? 0) | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(options.declaredLength), 2);
    return header;
  }
  let header: Buffer;
  const encoding = options.lengthEncoding ?? 'auto';
  if (encoding === '16') {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else if (encoding === '64') {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  } else if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = data.length;
  } else if (data.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  header[0] = (fin ? 0x80 : 0) | (options.rsv ?? 0) | opcode;
  if (masked) {
    header[1] |= 0x80;
    const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
    const maskedData = Buffer.from(data);
    for (let i = 0; i < maskedData.length; i += 1) maskedData[i] ^= mask[i & 3];
    return Buffer.concat([header, mask, maskedData]);
  }
  return Buffer.concat([header, data]);
}

interface ClientFrame {
  fin: boolean;
  rsv: number;
  opcode: number;
  masked: boolean;
  mask: Buffer | null;
  lengthCode: number;
  payload: Buffer;
}

function parseClientFrames(buffer: Buffer, out: ClientFrame[]): Buffer {
  let offset = 0;
  for (;;) {
    if (buffer.length - offset < 2) break;
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const rsv = (b0 & 0x70) >> 4;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    const lengthCode = b1 & 0x7f;
    let pos = offset + 2;
    let length = lengthCode;
    if (lengthCode === 126) {
      if (buffer.length - pos < 2) break;
      length = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (lengthCode === 127) {
      if (buffer.length - pos < 8) break;
      const big = buffer.readBigUInt64BE(pos);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('test parser: absurd client frame length');
      length = Number(big);
      pos += 8;
    }
    let mask: Buffer | null = null;
    if (masked) {
      if (buffer.length - pos < 4) break;
      mask = Buffer.from(buffer.subarray(pos, pos + 4));
      pos += 4;
    }
    if (buffer.length - pos < length) break;
    const payload = Buffer.from(buffer.subarray(pos, pos + length));
    if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
    out.push({ fin, rsv, opcode, masked, mask, lengthCode, payload });
    offset = pos + length;
  }
  return buffer.subarray(offset);
}

class InjectedDuplex extends Duplex {
  raw: Buffer = Buffer.alloc(0);
  frames: ClientFrame[] = [];
  handshakeEnd = -1;
  ended = false;
  private frameBuffer: Buffer = Buffer.alloc(0);

  constructor() {
    super({ allowHalfOpen: true });
  }

  _read(): void { /* inbound bytes are pushed by the test */ }

  _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const bytes = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk);
    this.raw = Buffer.concat([this.raw, bytes]);
    if (this.handshakeEnd < 0) {
      const index = this.raw.indexOf('\r\n\r\n');
      if (index >= 0) {
        this.handshakeEnd = index + 4;
        this.frameBuffer = Buffer.from(this.raw.subarray(this.handshakeEnd));
      }
    } else {
      this.frameBuffer = Buffer.concat([this.frameBuffer, bytes]);
    }
    if (this.handshakeEnd >= 0) this.frameBuffer = parseClientFrames(this.frameBuffer, this.frames);
    callback();
  }

  _final(callback: (error?: Error | null) => void): void {
    this.ended = true;
    callback();
  }

  get requestText(): string {
    return this.handshakeEnd >= 0 ? this.raw.subarray(0, this.handshakeEnd).toString('latin1') : '';
  }

  get requestComplete(): boolean {
    return this.handshakeEnd >= 0;
  }

  pushBytes(bytes: Buffer | string): void {
    this.push(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'latin1'));
  }

  async pushBytesSlowly(bytes: Buffer, sizes: number[]): Promise<void> {
    let offset = 0;
    let index = 0;
    while (offset < bytes.length) {
      const size = sizes[index % sizes.length];
      this.push(bytes.subarray(offset, offset + size));
      offset += size;
      index += 1;
      await tick();
    }
  }
}

function parseRequest(raw: string): Map<string, string[]> {
  const head = raw.split('\r\n\r\n')[0];
  const headers = new Map<string, string[]>();
  for (const line of head.split('\r\n').slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).toLowerCase();
    const value = line.slice(colon + 1).trim();
    const list = headers.get(name);
    if (list) list.push(value); else headers.set(name, [value]);
  }
  return headers;
}

function acceptFor(key: string): string {
  return createHash('sha1').update(key + WS_GUID).digest('base64');
}

function upgradeResponse(key: string, extraHeaders = ''): Buffer {
  return Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptFor(key) + '\r\n' + extraHeaders + '\r\n', 'latin1');
}

interface Harness {
  socket: InjectedDuplex;
  transport: CodexTransport;
  paths: string[];
  data: string[];
  closed: CodexTransportCloseInfo[];
  stderr: string[];
}

function createHarness(overrides: Partial<CodexDaemonWebSocketTransportOptions> = {}): Harness {
  const socket = new InjectedDuplex();
  const paths: string[] = [];
  const data: string[] = [];
  const closed: CodexTransportCloseInfo[] = [];
  const stderr: string[] = [];
  const base: CodexDaemonWebSocketTransportOptions = {
    socketPath: 'fake-control-socket',
    connector: 'direct',
    connectTimeoutMs: 1000,
    closeTimeoutMs: 40,
    netConnect: (path: string) => { paths.push(path); return socket as unknown as Socket; },
  };
  const transport = createCodexDaemonWebSocketTransport({ ...base, ...overrides });
  transport.onData((chunk) => { data.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')); });
  transport.onClose((info) => { closed.push(info); });
  transport.onStderr?.((chunk) => { stderr.push(chunk); });
  return { socket, transport, paths, data, closed, stderr };
}

async function readSocketRequest(socket: InjectedDuplex): Promise<{ raw: string; key: string }> {
  await waitUntil('upgrade request', () => socket.requestComplete);
  const raw = socket.requestText;
  return { raw, key: parseRequest(raw).get('sec-websocket-key')?.[0] ?? '' };
}

async function readUpgradeRequest(h: Harness): Promise<{ raw: string; key: string }> {
  return readSocketRequest(h.socket);
}

async function openHarness(h: Harness): Promise<{ raw: string; key: string }> {
  const request = await readUpgradeRequest(h);
  h.socket.pushBytes(upgradeResponse(request.key));
  await tick();
  return request;
}

async function closeQuietly(transport: CodexTransport): Promise<void> {
  try { await transport.close({ timeoutMs: 20 }); } catch { /* cleanup only */ }
}

async function expectErrorClose(h: Harness, code: string, message?: RegExp): Promise<CodexAppServerError> {
  await waitUntil('transport close', () => h.closed.length >= 1);
  await tick();
  assert.equal(h.closed.length, 1, 'onClose must fire exactly once');
  const info = h.closed[0];
  assert.equal(info.reason, 'error');
  const error = info.error;
  assert.ok(error instanceof CodexAppServerError, 'close error is a CodexAppServerError');
  assert.equal(error.code, code);
  if (message) assert.match(error.message, message);
  return error;
}

function frameMessage(frame: ClientFrame): any {
  if (frame.opcode !== 0x1) return undefined;
  try { return JSON.parse(frame.payload.toString('utf8')); } catch { return undefined; }
}

interface ProxyCall {
  exe: string;
  args: string[];
  options: CodexStdioSpawnOptions;
}

function createProxySpawn(): { spawnFn: CodexSpawnFn; calls: ProxyCall[]; children: ChildProcess[] } {
  const calls: ProxyCall[] = [];
  const children: ChildProcess[] = [];
  const spawnFn: CodexSpawnFn = (exe, args, options) => {
    calls.push({ exe, args: [...args], options });
    const child = nodeSpawn(process.execPath, ['-e', PROXY_HELPER], options);
    children.push(child);
    return child;
  };
  return { spawnFn, calls, children };
}

test('control socket path honors trimmed CODEX_HOME and falls back to ~/.codex', () => {
  const customHome = process.platform === 'win32' ? 'C:\\Users\\example\\.codex-custom' : '/home/example/.codex-custom';
  assert.equal(codexDaemonControlSocketPath({ CODEX_HOME: '  ' + customHome + '  ' }), join(customHome, 'app-server-control', 'app-server-control.sock'));
  assert.equal(codexDaemonControlSocketPath({ CODEX_HOME: '   ' }), join(homedir(), '.codex', 'app-server-control', 'app-server-control.sock'));
  assert.equal(codexDaemonControlSocketPath({ CODEX_HOME: '' }), join(homedir(), '.codex', 'app-server-control', 'app-server-control.sock'));
  assert.equal(codexDaemonControlSocketPath({}), join(homedir(), '.codex', 'app-server-control', 'app-server-control.sock'));
});

test('handshake request is exact: GET /, required headers, no Origin/extensions/subprotocol, resolved socket path passed to netConnect', async (t) => {
  const customHome = process.platform === 'win32' ? 'C:\\Users\\example\\codex home' : '/home/example/codex home';
  const h = createHarness({ socketPath: undefined, env: { CODEX_HOME: '  ' + customHome + '  ' } });
  t.after(async () => { await closeQuietly(h.transport); });
  const request = await readUpgradeRequest(h);
  const headers = parseRequest(request.raw);
  assert.equal(request.raw.split('\r\n')[0], 'GET / HTTP/1.1');
  assert.ok(request.raw.endsWith('\r\n\r\n'));
  assert.deepEqual([...headers.keys()].sort(), ['connection', 'host', 'sec-websocket-key', 'sec-websocket-version', 'upgrade']);
  assert.deepEqual(headers.get('host'), ['localhost']);
  assert.deepEqual(headers.get('upgrade'), ['websocket']);
  assert.deepEqual(headers.get('connection'), ['Upgrade']);
  assert.deepEqual(headers.get('sec-websocket-version'), ['13']);
  assert.equal(Buffer.from(request.key, 'base64').length, 16);
  assert.equal(headers.has('origin'), false);
  assert.equal(headers.has('sec-websocket-extensions'), false);
  assert.equal(headers.has('sec-websocket-protocol'), false);
  assert.equal(h.paths[0], join(customHome, 'app-server-control', 'app-server-control.sock'));
  assert.equal(h.transport.pid, undefined);
});

test('valid upgrade with case-insensitive headers delivered byte-by-byte opens the transport', async (t) => {
  const h = createHarness();
  t.after(async () => { await closeQuietly(h.transport); });
  const request = await readUpgradeRequest(h);
  const response = Buffer.from('HTTP/1.1 101 Switching Protocols\r\nupgrade: WebSocket\r\nconnection: keep-alive, Upgrade\r\nsec-websocket-accept: ' + acceptFor(request.key) + '\r\n\r\n', 'latin1');
  await h.socket.pushBytesSlowly(response, [1]);
  await h.transport.write('{"id":1}\n');
  await waitUntil('client frame', () => h.socket.frames.length === 1);
  const frame = h.socket.frames[0];
  assert.equal(frame.fin, true);
  assert.equal(frame.rsv, 0);
  assert.equal(frame.opcode, 0x1);
  assert.equal(frame.masked, true);
  assert.equal(frame.payload.toString('utf8'), '{"id":1}');
});

test('invalid upgrade responses fail closed with sanitized errors and no socket path leak', async (t) => {
  const cases: Array<{ name: string; response: (key: string) => Buffer | string; match: RegExp }> = [
    { name: 'HTTP 200', response: () => 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n', match: /HTTP status 200/ },
    { name: 'HTTP 403', response: () => 'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n', match: /HTTP status 403/ },
    { name: 'missing Upgrade', response: (key) => 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptFor(key) + '\r\n\r\n', match: /missing Upgrade/ },
    { name: 'wrong Upgrade', response: (key) => 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: h2c\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptFor(key) + '\r\n\r\n', match: /invalid Upgrade/ },
    { name: 'missing Connection', response: (key) => 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + acceptFor(key) + '\r\n\r\n', match: /missing Connection/ },
    { name: 'Connection without upgrade token', response: (key) => 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: keep-alive\r\nSec-WebSocket-Accept: ' + acceptFor(key) + '\r\n\r\n', match: /invalid Connection/ },
    { name: 'wrong accept', response: () => 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: AAAA\r\n\r\n', match: /invalid Sec-WebSocket-Accept/ },
    { name: 'duplicate accept', response: (key) => 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptFor(key) + '\r\nSec-WebSocket-Accept: ' + acceptFor(key) + '\r\n\r\n', match: /invalid Sec-WebSocket-Accept/ },
    { name: 'HTTP/1.0 status', response: (key) => 'HTTP/1.0 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptFor(key) + '\r\n\r\n', match: /invalid HTTP status line/ },
    { name: 'extension negotiated', response: (key) => 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptFor(key) + '\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n', match: /extension/ },
    { name: 'subprotocol selected', response: (key) => 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptFor(key) + '\r\nSec-WebSocket-Protocol: chat\r\n\r\n', match: /subprotocol/ },
    { name: 'malformed header line', response: () => 'HTTP/1.1 101 Switching Protocols\r\nBrokenHeader\r\n\r\n', match: /malformed/ },
    { name: 'headers over limit with terminator', response: (key) => 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptFor(key) + '\r\nX-Pad: ' + 'a'.repeat(400) + '\r\n\r\n', match: /exceed/ },
    { name: 'headers over limit without terminator', response: () => 'HTTP/1.1 101 Switching Protocols\r\nX-Pad: ' + 'a'.repeat(400), match: /exceed/ },
  ];
  for (const entry of cases) {
    const h = createHarness({ maxHttpHeaderBytes: 256 });
    t.after(async () => { await closeQuietly(h.transport); });
    const request = await readUpgradeRequest(h);
    const response = entry.response(request.key);
    h.socket.pushBytes(typeof response === 'string' ? Buffer.from(response, 'latin1') : response);
    const error = await expectErrorClose(h, 'WS_HANDSHAKE_FAILED', entry.match);
    assert.equal(error.message.includes('fake-control-socket'), false, entry.name + ': error leaked socket path');
    assert.equal(h.data.length, 0, entry.name + ': no protocol data may be delivered');
    await waitUntil(entry.name + ' socket destroyed', () => h.socket.destroyed);
  }
});

test('frames bundled with the 101 response are processed; text and binary messages become one JSONL line each', async (t) => {
  const h = createHarness();
  t.after(async () => { await closeQuietly(h.transport); });
  const request = await readUpgradeRequest(h);
  h.socket.pushBytes(Buffer.concat([upgradeResponse(request.key), serverFrame(0x1, '{"id":1,"result":{}}')]));
  await waitUntil('first message', () => h.data.length === 1);
  assert.equal(h.data[0], '{"id":1,"result":{}}\n');
  h.socket.pushBytes(serverFrame(0x2, '{"id":2,"result":{"binary":true}}'));
  await waitUntil('second message', () => h.data.length === 2);
  assert.equal(h.data[1], '{"id":2,"result":{"binary":true}}\n');
  assert.equal(h.closed.length, 0);
});

test('ping gets a masked pong; pong is ignored; control frames produce no data or close', async (t) => {
  const h = createHarness();
  t.after(async () => { await closeQuietly(h.transport); });
  await openHarness(h);
  h.socket.pushBytes(serverFrame(0x9, 'ping-payload'));
  await waitUntil('pong frame', () => h.socket.frames.some((frame) => frame.opcode === 0xa));
  const pong = h.socket.frames.find((frame) => frame.opcode === 0xa)!;
  assert.equal(pong.masked, true);
  assert.equal(pong.payload.toString('utf8'), 'ping-payload');
  const frameCount = h.socket.frames.length;
  h.socket.pushBytes(serverFrame(0xa, 'unsolicited-pong'));
  await delay(10);
  assert.equal(h.socket.frames.length, frameCount);
  assert.equal(h.data.length, 0);
  assert.equal(h.closed.length, 0);
});

test('reassembles fragmented text/binary messages with interleaved control frames and UTF-8 split across fragments', async (t) => {
  const h = createHarness();
  t.after(async () => { await closeQuietly(h.transport); });
  await openHarness(h);
  const message = '{"id":1,"result":"你好😀"}';
  const bytes = Buffer.from(message, 'utf8');
  const cut1 = bytes.indexOf(Buffer.from('你', 'utf8')) + 1;
  const cut2 = bytes.indexOf(Buffer.from('😀', 'utf8')) + 2;
  h.socket.pushBytes(serverFrame(0x1, bytes.subarray(0, cut1), { fin: false }));
  h.socket.pushBytes(serverFrame(0x9, 'mid'));
  h.socket.pushBytes(serverFrame(0x0, bytes.subarray(cut1, cut2), { fin: false }));
  h.socket.pushBytes(serverFrame(0xa, 'ignored'));
  h.socket.pushBytes(serverFrame(0x0, bytes.subarray(cut2), { fin: true }));
  await waitUntil('fragmented text', () => h.data.length === 1);
  assert.equal(h.data[0], message + '\n');
  await waitUntil('interleaved pong', () => h.socket.frames.some((frame) => frame.opcode === 0xa));
  const binary = Buffer.from('{"id":2,"result":"binary"}', 'utf8');
  h.socket.pushBytes(serverFrame(0x2, binary.subarray(0, 5), { fin: false }));
  h.socket.pushBytes(serverFrame(0x0, binary.subarray(5), { fin: true }));
  await waitUntil('fragmented binary', () => h.data.length === 2);
  assert.equal(h.data[1], binary.toString('utf8') + '\n');
});

test('server frames split across arbitrary transport chunks are buffered incrementally', async (t) => {
  const h = createHarness();
  t.after(async () => { await closeQuietly(h.transport); });
  await openHarness(h);
  const message = '{"id":1,"result":"slow"}';
  await h.socket.pushBytesSlowly(serverFrame(0x1, message), [1, 2, 1, 3]);
  await waitUntil('slow message', () => h.data.length === 1);
  assert.equal(h.data[0], message + '\n');
});

test('protocol violations fail closed with a sanitized error and onClose fires once', async (t) => {
  const cases: Array<{ name: string; code: string; match: RegExp; bytes: () => Buffer | Buffer[]; options?: Partial<CodexDaemonWebSocketTransportOptions> }> = [
    { name: 'masked server frame', code: 'WS_PROTOCOL_ERROR', match: /must not be masked/, bytes: () => serverFrame(0x1, '{"id":1}', { masked: true }) },
    { name: 'reserved bits', code: 'WS_PROTOCOL_ERROR', match: /reserved bits/, bytes: () => serverFrame(0x1, '{"id":1}', { rsv: 0x40 }) },
    { name: 'unknown data opcode', code: 'WS_PROTOCOL_ERROR', match: /unknown opcode/, bytes: () => serverFrame(0x3, 'x') },
    { name: 'unknown control opcode', code: 'WS_PROTOCOL_ERROR', match: /unknown opcode/, bytes: () => serverFrame(0xb, '') },
    { name: 'fragmented control frame', code: 'WS_PROTOCOL_ERROR', match: /control frame must not be fragmented/, bytes: () => serverFrame(0x9, 'x', { fin: false }) },
    { name: 'control payload too large', code: 'WS_PROTOCOL_ERROR', match: /control frame payload is too large/, bytes: () => serverFrame(0x9, 'x'.repeat(126)) },
    { name: 'continuation without start', code: 'WS_PROTOCOL_ERROR', match: /continuation frame has no message/, bytes: () => serverFrame(0x0, 'x') },
    { name: 'new data frame during fragment', code: 'WS_PROTOCOL_ERROR', match: /while a fragmented message was in progress/, bytes: () => [serverFrame(0x1, '{"id":', { fin: false }), serverFrame(0x1, '1}')] },
    { name: 'non-minimal 16-bit length', code: 'WS_PROTOCOL_ERROR', match: /non-minimal payload length/, bytes: () => serverFrame(0x1, '{"id":1}', { lengthEncoding: '16' }) },
    { name: 'non-minimal 64-bit length', code: 'WS_PROTOCOL_ERROR', match: /non-minimal payload length/, bytes: () => serverFrame(0x1, 'x', { lengthEncoding: '64' }) },
    { name: '64-bit length above safe integer', code: 'WS_PROTOCOL_ERROR', match: /not supported/, bytes: () => serverFrame(0x1, '', { declaredLength: 0xffffffffffffffffn }) },
    { name: 'close payload of one byte', code: 'WS_PROTOCOL_ERROR', match: /invalid payload/, bytes: () => serverFrame(0x8, Buffer.from([0x03])) },
    { name: 'close code not allowed on the wire', code: 'WS_PROTOCOL_ERROR', match: /invalid status code/, bytes: () => serverFrame(0x8, closePayload(1005)) },
    { name: 'close reason invalid UTF-8', code: 'WS_PROTOCOL_ERROR', match: /reason is not valid UTF-8/, bytes: () => serverFrame(0x8, Buffer.concat([closePayload(1000), Buffer.from([0xff])])) },
    { name: 'text payload invalid UTF-8', code: 'WS_INVALID_UTF8', match: /not valid UTF-8/, bytes: () => serverFrame(0x1, Buffer.from([0x7b, 0xff, 0x7d])) },
    { name: 'empty text message', code: 'WS_PROTOCOL_ERROR', match: /is empty/, bytes: () => serverFrame(0x1, '') },
    { name: 'raw newline inside a message', code: 'WS_PROTOCOL_ERROR', match: /raw line break/, bytes: () => serverFrame(0x1, '{"id":1}\n{"id":2}') },
    { name: 'message above maxMessageChars', code: 'WS_MESSAGE_TOO_LARGE', match: /exceeds the configured maximum/, bytes: () => serverFrame(0x1, '{"id":1,"pad":"xxxxxxxx"}'), options: { maxMessageChars: 16 } },
    { name: 'declared payload above maxMessageChars is rejected before buffering', code: 'WS_MESSAGE_TOO_LARGE', match: /exceeds the configured maximum/, bytes: () => serverFrame(0x1, '', { declaredLength: 70000 }), options: { maxMessageChars: 16 } },
  ];
  for (const entry of cases) {
    const h = createHarness(entry.options ?? {});
    t.after(async () => { await closeQuietly(h.transport); });
    await openHarness(h);
    const bytes = entry.bytes();
    if (Array.isArray(bytes)) {
      for (const chunk of bytes) h.socket.pushBytes(chunk);
    } else {
      h.socket.pushBytes(bytes);
    }
    const error = await expectErrorClose(h, entry.code, entry.match);
    assert.equal(error.message.includes('fake-control-socket'), false, entry.name + ': error leaked socket path');
    assert.equal(h.data.length, 0, entry.name + ': no partial message may be delivered');
    await waitUntil(entry.name + ' socket destroyed', () => h.socket.destroyed);
    await tick();
    assert.equal(h.closed.length, 1, entry.name + ': onClose must stay once');
  }
});

test('socket errors map to sanitized fail-closed errors without leaking the path or raw error text', async (t) => {
  const cases = [
    { code: 'ENOENT', expected: 'WS_SOCKET_MISSING', match: /was not found/ },
    { code: 'ECONNREFUSED', expected: 'WS_CONNECT_REFUSED', match: /refused the connection/ },
    { code: 'EACCES', expected: 'WS_CONNECT_ACCESS_DENIED', match: /was denied/ },
  ];
  for (const entry of cases) {
    const h = createHarness();
    t.after(async () => { await closeQuietly(h.transport); });
    await tick();
    assert.ok(h.socket.requestComplete, 'handshake was started');
    const raw = Object.assign(new Error('raw ' + entry.code + ' for fake-control-socket'), { code: entry.code });
    h.socket.destroy(raw);
    const error = await expectErrorClose(h, entry.expected, entry.match);
    assert.equal(error.message.includes('fake-control-socket'), false);
    assert.equal(error.message.includes('raw '), false);
    await waitUntil(entry.code + ' socket destroyed', () => h.socket.destroyed);
    await tick();
    assert.equal(h.closed.length, 1, entry.code + ': onClose must stay once');
  }
});

test('connect/handshake timeout, EOF during handshake, EOF after open and abrupt close all fail closed', async (t) => {
  const timeout = createHarness({ connectTimeoutMs: 30 });
  t.after(async () => { await closeQuietly(timeout.transport); });
  await waitUntil('timeout request', () => timeout.socket.requestComplete);
  await expectErrorClose(timeout, 'WS_CONNECT_TIMEOUT', /timed out/);
  assert.equal(timeout.closed[0].error?.message.includes('fake-control-socket'), false);
  await waitUntil('timeout socket destroyed', () => timeout.socket.destroyed);

  const eofHandshake = createHarness();
  t.after(async () => { await closeQuietly(eofHandshake.transport); });
  await readUpgradeRequest(eofHandshake);
  eofHandshake.socket.push(null);
  await expectErrorClose(eofHandshake, 'WS_UNEXPECTED_EOF', /during the WebSocket handshake/);
  await waitUntil('handshake EOF socket destroyed', () => eofHandshake.socket.destroyed);

  const eofOpen = createHarness();
  t.after(async () => { await closeQuietly(eofOpen.transport); });
  await openHarness(eofOpen);
  eofOpen.socket.push(null);
  await expectErrorClose(eofOpen, 'WS_UNEXPECTED_EOF', /without a close frame/);
  await waitUntil('open EOF socket destroyed', () => eofOpen.socket.destroyed);

  const abrupt = createHarness();
  t.after(async () => { await closeQuietly(abrupt.transport); });
  await openHarness(abrupt);
  abrupt.socket.destroy();
  await expectErrorClose(abrupt, 'WS_UNEXPECTED_EOF', /closed unexpectedly/);
  await tick();
  assert.equal(abrupt.closed.length, 1);
});

test('close is idempotent, sends a masked close frame, echoes remote close and tears down on timeout', async (t) => {
  const graceful = createHarness({ closeTimeoutMs: 40 });
  t.after(async () => { await closeQuietly(graceful.transport); });
  await openHarness(graceful);
  const p1 = graceful.transport.close({ timeoutMs: 200 });
  const p2 = graceful.transport.close({ timeoutMs: 200 });
  assert.equal(p1, p2, 'close() is idempotent and returns the same promise');
  await waitUntil('client close frame', () => graceful.socket.frames.some((frame) => frame.opcode === 0x8));
  assert.equal(graceful.closed.length, 0, 'onClose waits for the close handshake or timeout');
  graceful.socket.pushBytes(serverFrame(0x8, closePayload(1000)));
  await p1;
  assert.equal(graceful.closed.length, 1);
  assert.equal(graceful.closed[0].reason, 'closed');
  assert.equal(graceful.socket.frames.filter((frame) => frame.opcode === 0x8).length, 1);
  const closeFrame = graceful.socket.frames.find((frame) => frame.opcode === 0x8)!;
  assert.equal(closeFrame.masked, true);
  assert.equal(closeFrame.payload.readUInt16BE(0), 1000);
  await waitUntil('graceful socket destroyed', () => graceful.socket.destroyed);
  await assert.rejects(Promise.resolve(graceful.transport.write('{"id":1}\n')), (error: unknown) => error instanceof CodexAppServerError && error.code === 'TRANSPORT_CLOSED');
  await graceful.transport.close();
  assert.equal(graceful.closed.length, 1);

  const remote = createHarness({ closeTimeoutMs: 30 });
  t.after(async () => { await closeQuietly(remote.transport); });
  await openHarness(remote);
  remote.socket.pushBytes(serverFrame(0x8, Buffer.concat([closePayload(1000), Buffer.from('bye')])));
  await waitUntil('remote close', () => remote.closed.length === 1);
  assert.equal(remote.closed[0].reason, 'closed');
  const echo = remote.socket.frames.find((frame) => frame.opcode === 0x8);
  assert.ok(echo, 'remote close is echoed');
  assert.equal(echo.masked, true);
  assert.equal(echo.payload.readUInt16BE(0), 1000);
  await waitUntil('remote socket ended', () => remote.socket.ended);
  await waitUntil('remote socket destroyed by teardown timer', () => remote.socket.destroyed);
  await assert.rejects(Promise.resolve(remote.transport.write('{"id":2}\n')), (error: unknown) => error instanceof CodexAppServerError && error.code === 'TRANSPORT_CLOSED');
  await tick();
  assert.equal(remote.closed.length, 1);

  const timeout = createHarness({ closeTimeoutMs: 30 });
  t.after(async () => { await closeQuietly(timeout.transport); });
  await openHarness(timeout);
  await timeout.transport.close({ timeoutMs: 30 });
  assert.equal(timeout.closed.length, 1);
  assert.equal(timeout.closed[0].reason, 'closed');
  assert.ok(timeout.socket.frames.some((frame) => frame.opcode === 0x8), 'close frame was sent before teardown');
  await waitUntil('timeout socket destroyed', () => timeout.socket.destroyed);

  const early = createHarness();
  t.after(async () => { await closeQuietly(early.transport); });
  await early.transport.close();
  assert.equal(early.closed.length, 1);
  assert.equal(early.closed[0].reason, 'closed');
  await waitUntil('early socket destroyed', () => early.socket.destroyed);
  assert.equal(early.closed.length, 1);

  const mid = createHarness();
  t.after(async () => { await closeQuietly(mid.transport); });
  await readUpgradeRequest(mid);
  await mid.transport.close();
  assert.equal(mid.closed.length, 1);
  assert.equal(mid.closed[0].reason, 'closed');
  await waitUntil('mid-handshake socket destroyed', () => mid.socket.destroyed);
});

test('write maps one JSONL line to one masked text frame with 7/16/64-bit lengths and a fresh mask per frame', async (t) => {
  const h = createHarness({ maxMessageChars: 200000 });
  t.after(async () => { await closeQuietly(h.transport); });
  await openHarness(h);
  const line200 = 'a'.repeat(200);
  const line70k = 'b'.repeat(70000);
  await h.transport.write('{"id":1}\n');
  await h.transport.write(line200);
  await h.transport.write(line70k + '\r\n');
  await h.transport.write('{"id":2}');
  await waitUntil('four frames', () => h.socket.frames.length === 4);
  const [small, medium, large, noNewline] = h.socket.frames;
  assert.ok(small.lengthCode < 126, 'small frames use the 7-bit length field');
  assert.equal(small.payload.toString('utf8'), '{"id":1}');
  assert.equal(medium.lengthCode, 126);
  assert.equal(medium.payload.toString('utf8'), line200);
  assert.equal(large.lengthCode, 127);
  assert.equal(large.payload.length, 70000);
  assert.equal(large.payload.toString('utf8'), line70k);
  assert.equal(noNewline.payload.toString('utf8'), '{"id":2}');
  for (const frame of h.socket.frames) {
    assert.equal(frame.fin, true);
    assert.equal(frame.opcode, 0x1);
    assert.equal(frame.masked, true);
    assert.equal(frame.rsv, 0);
  }
  const masks = new Set(h.socket.frames.map((frame) => frame.mask!.toString('hex')));
  assert.ok(masks.size >= 2, 'each frame gets a fresh random mask');
});

test('write refuses multi-line, empty and over-limit payloads and fails closed without sending a frame', async (t) => {
  const invalid = ['', '\n', '\r\n', '{"a":1}\n{"b":2}\n', '{"a":1}\n{"b":2}', 'a\rb', 'a\r'];
  for (const data of invalid) {
    const h = createHarness();
    t.after(async () => { await closeQuietly(h.transport); });
    await openHarness(h);
    await assert.rejects(Promise.resolve(h.transport.write(data)), (error: unknown) => error instanceof CodexAppServerError && error.code === 'WS_INVALID_WRITE' && error.message.includes('exactly one non-empty JSONL line'));
    const error = await expectErrorClose(h, 'WS_INVALID_WRITE', /exactly one non-empty JSONL line/);
    assert.equal(error.message.includes('fake-control-socket'), false);
    assert.equal(h.socket.frames.length, 0, 'an invalid write must not send partial frames');
    await waitUntil('invalid write socket destroyed', () => h.socket.destroyed);
  }
  const tooBig = createHarness({ maxMessageChars: 10 });
  t.after(async () => { await closeQuietly(tooBig.transport); });
  await openHarness(tooBig);
  await assert.rejects(Promise.resolve(tooBig.transport.write('0123456789A')), (error: unknown) => error instanceof CodexAppServerError && error.code === 'WS_MESSAGE_TOO_LARGE');
  await expectErrorClose(tooBig, 'WS_MESSAGE_TOO_LARGE', /outbound WebSocket message exceeds/);
  assert.equal(tooBig.socket.frames.length, 0);
});

test('writes are queued until the handshake completes and rejected if the handshake fails', async (t) => {
  const h = createHarness();
  t.after(async () => { await closeQuietly(h.transport); });
  const first = h.transport.write('{"id":1}\n');
  const second = h.transport.write('{"id":2}\n');
  await tick();
  assert.equal(h.socket.frames.length, 0, 'no frame may be flushed before the 101 response');
  const request = await readUpgradeRequest(h);
  h.socket.pushBytes(upgradeResponse(request.key));
  await Promise.all([first, second]);
  await waitUntil('two queued frames', () => h.socket.frames.length === 2);
  assert.deepEqual(h.socket.frames.map((frame) => frame.payload.toString('utf8')), ['{"id":1}', '{"id":2}']);

  const failed = createHarness();
  t.after(async () => { await closeQuietly(failed.transport); });
  const queued = failed.transport.write('{"id":1}\n');
  await readUpgradeRequest(failed);
  failed.socket.pushBytes('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
  await assert.rejects(Promise.resolve(queued), (error: unknown) => error instanceof CodexAppServerError && error.code === 'WS_HANDSHAKE_FAILED');
  await expectErrorClose(failed, 'WS_HANDSHAKE_FAILED', /HTTP status 403/);
  assert.equal(failed.socket.frames.length, 0);
});

test('existing CodexAppServerClient works over this transport: initialize and a short request', async (t) => {
  const socket = new InjectedDuplex();
  const issues: CodexProtocolIssue[] = [];
  const client = createCodexDaemonClient({
    socketPath: 'fake-control-socket',
    connector: 'direct',
    netConnect: () => socket as unknown as Socket,
    requestTimeoutMs: 2000,
    closeTimeoutMs: 40,
    onProtocolIssue: (issue) => { issues.push(issue); },
  });
  t.after(async () => { try { await client.close(); } catch { /* cleanup only */ } });
  const initPromise = client.initialize();
  const request = await readSocketRequest(socket);
  socket.pushBytes(upgradeResponse(request.key));
  await waitUntil('initialize frame', () => socket.frames.some((frame) => frameMessage(frame)?.method === 'initialize'));
  const initFrame = socket.frames.find((frame) => frameMessage(frame)?.method === 'initialize')!;
  const initMessage = frameMessage(initFrame);
  assert.equal(initMessage.params.capabilities.experimentalApi, false, 'experimentalApi defaults to false');
  assert.equal(initMessage.params.clientInfo.name, 'hozo');
  socket.pushBytes(serverFrame(0x1, JSON.stringify({
    id: initMessage.id,
    result: { userAgent: 'fake-codex/0.179.0', codexHome: 'fake', platformFamily: 'test', platformOs: 'test' },
  })));
  await waitUntil('initialized notification', () => socket.frames.some((frame) => frameMessage(frame)?.method === 'initialized'));
  const initialized = await initPromise;
  assert.match(initialized.userAgent, /0\.179\.0/);
  assert.equal(client.ready, true);
  assert.equal(client.initializedSent, true);
  assert.equal(client.experimentalApiDeclared, false);
  assert.equal(client.pid, undefined);

  const listPromise = client.threadLoadedList({});
  await waitUntil('thread/loaded/list frame', () => socket.frames.some((frame) => frameMessage(frame)?.method === 'thread/loaded/list'));
  const listFrame = socket.frames.find((frame) => frameMessage(frame)?.method === 'thread/loaded/list')!;
  const listMessage = frameMessage(listFrame);
  socket.pushBytes(serverFrame(0x1, JSON.stringify({ id: listMessage.id, result: { data: ['thr_1'], nextCursor: null } })));
  const listed = await listPromise;
  assert.deepEqual(listed, { data: ['thr_1'], nextCursor: null });
  assert.equal(issues.filter((issue) => issue.fatal).length, 0);
  for (const frame of socket.frames) {
    assert.equal(frame.opcode, 0x1);
    assert.equal(frame.fin, true);
    assert.equal(frame.payload.toString('utf8').includes('\n'), false, 'each WebSocket message is one JSON line');
  }
  const closePromise = client.close();
  await waitUntil('client close frame', () => socket.frames.some((frame) => frame.opcode === 0x8));
  socket.pushBytes(serverFrame(0x8, closePayload(1000)));
  await closePromise;
  assert.equal(client.state, 'closed');
});

test('proxy connector spawns codex app-server proxy as a raw byte tunnel and terminates the child on close', async (t) => {
  const socketPath = process.platform === 'win32' ? 'C:\\fake\\app-server-control\\app-server-control.sock' : '/tmp/fake/app-server-control/app-server-control.sock';
  const proxy = createProxySpawn();
  const transport = createCodexDaemonWebSocketTransport({
    socketPath,
    env: { CODEX_HOME: 'C:\\fake-home' },
    connector: 'proxy',
    exe: 'fake-codex',
    spawnFn: proxy.spawnFn,
    connectTimeoutMs: 3000,
    closeTimeoutMs: 500,
  });
  const data: string[] = [];
  const closed: CodexTransportCloseInfo[] = [];
  const stderr: string[] = [];
  transport.onData((chunk) => { data.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')); });
  transport.onClose((info) => { closed.push(info); });
  transport.onStderr?.((chunk) => { stderr.push(chunk); });
  t.after(async () => {
    try { await transport.close({ timeoutMs: 300 }); } catch { /* cleanup only */ }
    for (const child of proxy.children) {
      if (child.exitCode === null && child.signalCode === null) { try { child.kill(); } catch { /* already gone */ } }
    }
  });
  await waitUntil('proxy spawn', () => proxy.calls.length === 1);
  assert.equal(proxy.calls[0].exe, 'fake-codex');
  assert.deepEqual(proxy.calls[0].args, ['app-server', 'proxy', '--sock', socketPath]);
  assert.equal(proxy.calls[0].options.shell, false);
  assert.equal(proxy.calls[0].options.windowsHide, true);
  assert.deepEqual(proxy.calls[0].options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(proxy.calls[0].options.env.CODEX_HOME, 'C:\\fake-home');
  await transport.write('{"id":7,"method":"ping"}\n');
  await waitUntil('proxy response', () => data.length === 1);
  assert.equal(data[0], '{"id":7,"result":{"echoed":"ping"}}\n');
  await waitUntil('proxy stderr diagnostic', () => stderr.join('').includes('fake-proxy-diagnostic'));
  assert.equal(closed.length, 0);
  assert.equal(transport.pid, undefined);
  const child = proxy.children[0];
  await transport.close({ timeoutMs: 800 });
  await waitUntil('proxy child exited', () => child.exitCode !== null || child.signalCode !== null);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].reason, 'closed');
  assert.equal(proxy.calls.length, 1);
  await transport.close();
  assert.equal(proxy.calls.length, 1);
});

test('proxy stdout is never parsed as JSONL: raw JSONL fails the WebSocket handshake', async (t) => {
  const line = JSON.stringify({ id: 1, result: {} }) + '\n';
  const script = 'process.stdout.write(' + JSON.stringify(line) + ', function () { process.exit(0); });';
  const spawnFn: CodexSpawnFn = (_exe, _args, options) => nodeSpawn(process.execPath, ['-e', script], options);
  const transport = createCodexDaemonWebSocketTransport({
    socketPath: 'fake-control-socket',
    connector: 'proxy',
    exe: 'fake-codex',
    spawnFn,
    connectTimeoutMs: 2000,
    closeTimeoutMs: 50,
  });
  const data: string[] = [];
  const closed: CodexTransportCloseInfo[] = [];
  transport.onData((chunk) => { data.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')); });
  transport.onClose((info) => { closed.push(info); });
  t.after(async () => { try { await transport.close({ timeoutMs: 30 }); } catch { /* cleanup only */ } });
  await waitUntil('transport close', () => closed.length === 1);
  assert.equal(closed[0].reason, 'error');
  assert.ok(closed[0].error instanceof CodexAppServerError);
  assert.equal(closed[0].error.code, 'WS_UNEXPECTED_EOF');
  assert.match(closed[0].error.message, /during the WebSocket handshake/);
  assert.equal(data.length, 0, 'JSONL on proxy stdout must not be delivered as protocol data');
});

test('proxy connector fails closed when spawn throws or the child exits non-zero before the handshake', async (t) => {
  const throwing: CodexSpawnFn = () => { throw new Error('raw spawn failure with C:\\secret\\path'); };
  const failed = createCodexDaemonWebSocketTransport({
    socketPath: 'fake-control-socket',
    connector: 'proxy',
    exe: 'fake-codex',
    spawnFn: throwing,
    connectTimeoutMs: 500,
  });
  const closed: CodexTransportCloseInfo[] = [];
  failed.onClose((info) => { closed.push(info); });
  t.after(async () => { try { await failed.close({ timeoutMs: 20 }); } catch { /* cleanup only */ } });
  await waitUntil('spawn failure close', () => closed.length === 1);
  assert.equal(closed[0].reason, 'error');
  assert.ok(closed[0].error instanceof CodexAppServerError);
  assert.equal(closed[0].error.code, 'WS_CONNECT_FAILED');
  assert.match(closed[0].error.message, /proxy/);
  assert.equal(closed[0].error.message.includes('secret'), false);

  const exitingScript = 'process.stderr.write("proxy failed to connect\\n"); process.exit(3);';
  const spawnFn: CodexSpawnFn = (_exe, _args, options) => nodeSpawn(process.execPath, ['-e', exitingScript], options);
  const exited = createCodexDaemonWebSocketTransport({
    socketPath: 'fake-control-socket',
    connector: 'proxy',
    exe: 'fake-codex',
    spawnFn,
    connectTimeoutMs: 1000,
    closeTimeoutMs: 20,
  });
  const exitClosed: CodexTransportCloseInfo[] = [];
  exited.onClose((info) => { exitClosed.push(info); });
  t.after(async () => { try { await exited.close({ timeoutMs: 20 }); } catch { /* cleanup only */ } });
  await waitUntil('child exit close', () => exitClosed.length === 1);
  assert.equal(exitClosed[0].reason, 'error');
  assert.ok(exitClosed[0].error instanceof CodexAppServerError);
  assert.equal(exitClosed[0].error.code, 'WS_PROXY_EXITED');
});
