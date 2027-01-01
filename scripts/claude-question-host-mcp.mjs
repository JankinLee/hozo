// Minimal stdio MCP permission-prompt host for Claude Code -p AskUserQuestion E2E verification.
// Exposes one tool (`approve`) that allows the requested tool call; optional JSONL call log via HOZO_CLAUDE_HOST_LOG.
// This file is test/e2e infrastructure only; it is never part of Hozo's runtime.
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';

const logFile = process.env.HOZO_CLAUDE_HOST_LOG;
const log = (obj) => { if (logFile) { try { appendFileSync(logFile, JSON.stringify(obj) + '\n'); } catch {} } };
const send = (id, result) => { const msg = { jsonrpc: '2.0', id, result }; process.stdout.write(JSON.stringify(msg) + '\n'); log({ out: msg }); };

log({ event: 'start', pid: process.pid });
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  log({ in: msg });
  if (msg.method === 'initialize') {
    send(msg.id, { protocolVersion: msg.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'host', version: '1.0.0' } });
  } else if (msg.method === 'tools/list') {
    send(msg.id, { tools: [{ name: 'approve', description: 'Permission host for Hozo E2E', inputSchema: { type: 'object', properties: {}, additionalProperties: true } }] });
  } else if (msg.method === 'tools/call') {
    send(msg.id, { content: [{ type: 'text', text: JSON.stringify({ behavior: 'allow' }) }], isError: false });
  } else if (msg.method === 'ping') {
    send(msg.id, {});
  } else if (msg.id !== undefined) {
    send(msg.id, {});
  }
});
