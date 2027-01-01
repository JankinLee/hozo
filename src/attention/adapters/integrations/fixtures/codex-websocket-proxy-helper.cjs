'use strict';
// Test-only fake for 'codex app-server proxy': raw stdio bytes to/from a minimal WebSocket echo endpoint.
// Used by codex-app-server-websocket.spec.ts through an injected spawnFn; never shipped in production.
const crypto = require('node:crypto');
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
let handshake = false;
let pending = Buffer.alloc(0);
let frameBuffer = Buffer.alloc(0);

function encodeServerFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length]);
  } else if (data.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  process.stdout.write(Buffer.concat([header, data]));
}

function consumeFrames() {
  for (;;) {
    if (frameBuffer.length < 2) return;
    const b0 = frameBuffer[0];
    const b1 = frameBuffer[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let offset = 2;
    let length = b1 & 0x7f;
    if (length === 126) {
      if (frameBuffer.length < 4) return;
      length = frameBuffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (frameBuffer.length < 10) return;
      length = Number(frameBuffer.readBigUInt64BE(2));
      offset = 10;
    }
    if (!masked) {
      process.stderr.write('fake proxy: expected a masked client frame\n');
      process.exit(4);
    }
    if (frameBuffer.length < offset + 4) return;
    const mask = frameBuffer.subarray(offset, offset + 4);
    offset += 4;
    if (frameBuffer.length < offset + length) return;
    const payload = Buffer.from(frameBuffer.subarray(offset, offset + length));
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
    frameBuffer = frameBuffer.subarray(offset + length);
    if (opcode === 0x1) {
      let message = null;
      try { message = JSON.parse(payload.toString('utf8')); } catch { message = null; }
      if (message && typeof message === 'object' && 'id' in message) {
        encodeServerFrame(0x1, JSON.stringify({
          id: message.id,
          result: { echoed: typeof message.method === 'string' ? message.method : 'ok' },
        }));
      }
    } else if (opcode === 0x9) {
      encodeServerFrame(0xa, payload);
    } else if (opcode === 0x8) {
      encodeServerFrame(0x8, payload.subarray(0, 2));
      process.stdout.write('', () => setTimeout(() => process.exit(0), 20));
      return;
    }
  }
}

process.stderr.write('fake-proxy-diagnostic\n');
process.stdin.on('data', (chunk) => {
  if (!handshake) {
    pending = Buffer.concat([pending, chunk]);
    const index = pending.indexOf('\r\n\r\n');
    if (index < 0) return;
    const head = pending.subarray(0, index).toString('latin1');
    frameBuffer = pending.subarray(index + 4);
    pending = Buffer.alloc(0);
    const keyMatch = /^Sec-WebSocket-Key:\s*(.+)$/im.exec(head);
    if (!keyMatch) {
      process.stderr.write('fake proxy: missing key\n');
      process.exit(5);
    }
    const accept = crypto.createHash('sha1').update(keyMatch[1].trim() + GUID).digest('base64');
    process.stdout.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    handshake = true;
    consumeFrames();
    return;
  }
  frameBuffer = Buffer.concat([frameBuffer, chunk]);
  consumeFrames();
});
process.stdin.on('end', () => process.exit(0));
