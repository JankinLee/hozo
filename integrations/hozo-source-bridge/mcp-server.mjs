#!/usr/bin/env node
/**
 * Minimal zero-dependency stdio MCP server exposing one submit-only soft-channel tool:
 * hozo_request_attention. It appends to a configured JSONL file consumed by Hozo's existing
 * read-only custom source adapter. It cannot return a user decision, approve/execute anything,
 * write back to a source, or intercept native approvals.
 */
import { createInterface } from 'node:readline';
import { appendAttentionRequest, initBridgeFile, MAX_SUMMARY_CHARS, normalizeSummary, normalizeAttentionId } from './bridge.mjs';

const SERVER_NAME = 'hozo-source-bridge';
const SERVER_VERSION = '0.1.0';
const PROTOCOL_VERSION = '2024-11-05';
const RATE_WINDOW_MS = 60_000;
const MAX_PER_MINUTE = (() => {
  const raw = process.env.HOZO_SOURCE_BRIDGE_MAX_PER_MINUTE;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 1000) : 10;
})();
const acceptedAt = [];

function pruneAccepted(now) {
  while (acceptedAt.length > 0 && now - acceptedAt[0] >= RATE_WINDOW_MS) acceptedAt.shift();
}

function rateLimitError(now) {
  pruneAccepted(now);
  if (acceptedAt.length < MAX_PER_MINUTE) return null;
  return 'hozo_request_attention rate limit exceeded: at most ' + MAX_PER_MINUTE + ' accepted requests per ' + (RATE_WINDOW_MS / 1000) + 's in this server process. No request was appended. Wait and retry only if the user still needs attention.';
}

function readFileArg(argv) {
  const eq = argv.find(a => a.startsWith('--file='));
  if (eq) return eq.slice('--file='.length);
  const i = argv.indexOf('--file');
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  return process.env.HOZO_SOURCE_BRIDGE_FILE;
}

let filePath;
try {
  filePath = readFileArg(process.argv.slice(2));
  if (!filePath) throw new Error('a bridge file is required: --file <path> or HOZO_SOURCE_BRIDGE_FILE');
  filePath = initBridgeFile(filePath).file;
} catch (error) {
  console.error(SERVER_NAME + ': ' + (error && error.message ? error.message : String(error)));
  process.exit(1);
}

const TOOL = {
  name: 'hozo_request_attention',
  description: [
    'Submit a short request for the user\'s attention to a configured Hozo custom JSONL source.',
    'This is a submit-only soft channel: it does NOT return or wait for a user decision, cannot',
    'approve/deny/execute anything, does not write back to the calling agent, and cannot intercept',
    'or replace the host\'s native approval UI. Hozo may judge, prioritize, hold or ignore the request',
    'under its own Frame and budget. Do not pass secrets, tokens, credentials, raw tool arguments or',
    'private transcripts; summary is plain text limited to ' + MAX_SUMMARY_CHARS + ' characters. This server process also enforces a small per-minute accepted-submission limit (default 10, configurable via HOZO_SOURCE_BRIDGE_MAX_PER_MINUTE).'
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', maxLength: 400, description: 'Plain-text summary of what needs attention; no secrets or raw tool arguments.' },
      id: { type: 'string', description: 'Optional caller-chosen id (unique per request; the bridge itself does not dedupe retries).' }
    },
    required: ['summary'],
    additionalProperties: false
  }
};

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

function toolError(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function handleCall(params) {
  const name = params && params.name;
  if (name !== TOOL.name) return { error: { code: -32602, message: 'unknown tool: ' + String(name) } };
  const args = params && params.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { result: toolError('arguments must be an object') };
  const extra = Object.keys(args).filter(k => k !== 'summary' && k !== 'id');
  if (extra.length) return { result: toolError('unexpected argument(s): ' + extra.join(', ')) };
  // Validate before consuming the in-process rate budget so malformed calls do not use quota.
  try {
    normalizeSummary(args.summary);
    normalizeAttentionId(args.id);
  } catch (error) {
    return { result: toolError('hozo_request_attention failed: ' + (error && error.message ? error.message : String(error))) };
  }
  const now = Date.now();
  const limited = rateLimitError(now);
  if (limited) return { result: toolError(limited) };
  try {
    const submitted = appendAttentionRequest(filePath, { summary: args.summary, id: args.id });
    acceptedAt.push(now);
    return {
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            submitted: true,
            eventId: submitted.event.attentionId,
            status: submitted.event.status,
            file: submitted.file,
            decision: null,
            note: 'Appended to the configured Hozo custom-source JSONL file. Hozo ingests it on a later poll under its own Frame and budget. This call does not return a user decision and does not authorize any action; continue without assuming an answer.'
          }, null, 2)
        }]
      }
    };
  } catch (error) {
    return { result: toolError('hozo_request_attention failed: ' + (error && error.message ? error.message : String(error))) };
  }
}

function handleMessage(message) {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return errorResponse(message && message.id, -32600, 'Invalid Request');
  const { id, method, params } = message;
  if (method === undefined) return errorResponse(id, -32600, 'Invalid Request');
  // Notifications never receive a response, including notifications/initialized.
  if (id === undefined) return null;
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: 'Submit-only soft channel. Use hozo_request_attention to ask Hozo to surface a brief request; no user answer is returned and native approvals cannot be intercepted.'
      }
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: [TOOL] } };
  if (method === 'tools/call') {
    const handled = handleCall(params);
    if (handled.error) return errorResponse(id, handled.error.code, handled.error.message);
    return { jsonrpc: '2.0', id, result: handled.result };
  }
  return errorResponse(id, -32601, 'Method not found: ' + method);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); }
  catch { send(errorResponse(null, -32700, 'Parse error')); return; }
  try {
    const response = handleMessage(message);
    if (response) send(response);
  } catch (error) {
    send(errorResponse(message && message.id, -32603, 'Internal error: ' + (error && error.message ? error.message : String(error))));
  }
});
