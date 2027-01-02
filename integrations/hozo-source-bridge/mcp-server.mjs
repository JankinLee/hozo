#!/usr/bin/env node
/**
 * Minimal zero-dependency stdio MCP server for the local Source Bridge:
 * - hozo_request_attention: append a short request (optionally with structured options).
 * - hozo_wait_for_decision: wait for an explicit Owner choice Hozo writes to the configured local reply file.
 * It cannot approve/execute, intercept native approvals, or manufacture source receipts. The reply file is
 * a local outbox, not a source writeback; only an Owner click in Hozo produces an answer.
 */
import { createInterface } from 'node:readline';
import { appendAttentionRequest, initBridgeFile, MAX_SUMMARY_CHARS, normalizeSummary, normalizeAttentionId, normalizeOptions, waitForBridgeAnswer } from './bridge.mjs';

const SERVER_NAME = 'hozo-source-bridge';
const SERVER_VERSION = '0.2.0';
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

function readPathArg(argv, name, envName) {
  const eq = argv.find(a => a.startsWith(name + '='));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  return envName ? process.env[envName] : undefined;
}

let filePath;
try {
  filePath = readPathArg(process.argv.slice(2), '--file', 'HOZO_SOURCE_BRIDGE_FILE');
  if (!filePath) throw new Error('a bridge file is required: --file <path> or HOZO_SOURCE_BRIDGE_FILE');
  filePath = initBridgeFile(filePath).file;
} catch (error) {
  console.error(SERVER_NAME + ': ' + (error && error.message ? error.message : String(error)));
  process.exit(1);
}

const answersPath = readPathArg(process.argv.slice(2), '--answers', 'HOZO_SOURCE_BRIDGE_ANSWERS');

const REQUEST_TOOL = {
  name: 'hozo_request_attention',
  description: [
    'Submit a short request for the user\'s attention to a configured Hozo custom JSONL source.',
    'This is a soft channel: it does NOT return or wait for a user decision, cannot approve/deny/execute',
    'anything, cannot intercept or replace the host\'s native approval UI, and does not create a source',
    'receipt. Hozo may judge, prioritize, hold or ignore the request under its own Frame and budget.',
    'Optional choices are returned ONLY when the Hozo source has an explicit local reply file configured',
    'and the Owner explicitly clicks one. If you omit options, Hozo may still offer and return its own A_hozo M10',
    'value paths on a reply-capable source; use hozo_wait_for_decision for either kind. Do not pass secrets, tokens,',
    'credentials, raw tool arguments or private transcripts; summary is plain text limited to ' + MAX_SUMMARY_CHARS + ' characters.',
    'This server process also enforces a small per-minute accepted-submission limit (default 10, configurable via HOZO_SOURCE_BRIDGE_MAX_PER_MINUTE).'
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', maxLength: 400, description: 'Plain-text summary of what needs attention; no secrets or raw tool arguments.' },
      id: { type: 'string', description: 'Optional caller-chosen id (unique per request; the bridge itself does not dedupe retries).' },
      options: {
        type: 'array',
        maxItems: 6,
        description: 'Optional explicit choices. Hozo shows buttons only when that source has a reply file configured and the Owner is looking at the card. If omitted, Hozo may generate its own A_hozo value paths (returned with optionSource=hozo.m10). Each choice has a label and optional stable id/description; ids default to o1..o6.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', maxLength: 40, description: 'Stable choice id: letters, digits, dot, underscore or dash.' },
            label: { type: 'string', maxLength: 120, description: 'Short button label.' },
            description: { type: 'string', maxLength: 300, description: 'Optional explanatory text.' }
          },
          required: ['label'],
          additionalProperties: false
        }
      }
    },
    required: ['summary'],
    additionalProperties: false
  }
};

const WAIT_TOOL = {
  name: 'hozo_wait_for_decision',
  description: [
    'Wait for an explicit Owner choice that Hozo appended to the configured local reply file for a previously submitted attentionId (source-supplied options or, when none were supplied, A_hozo value paths with optionSource=hozo.m10).',
    'This only works when the Hozo source is configured with reply.path and the Owner clicks one of the offered options.',
    'Requires this server to be started with --answers <path> or HOZO_SOURCE_BRIDGE_ANSWERS.',
    'A timeout means no answer yet (the request may be pending, deferred or ignored by Hozo), never rejection;',
    'it does not approve/execute anything, does not bypass native approvals and is not a source receipt.'
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      attentionId: { type: 'string', description: 'The id returned by hozo_request_attention.' },
      timeoutSeconds: { type: 'integer', minimum: 0, maximum: 3600, description: 'How long to wait. Defaults to 60 seconds; 0 performs a single check.' }
    },
    required: ['attentionId'],
    additionalProperties: false
  }
};

const TOOLS = [REQUEST_TOOL, WAIT_TOOL];

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

function toolError(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

async function handleCall(params) {
  const name = params && params.name;
  if (name !== REQUEST_TOOL.name && name !== WAIT_TOOL.name) return { error: { code: -32602, message: 'unknown tool: ' + String(name) } };
  const args = params && params.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { result: toolError('arguments must be an object') };

  if (name === REQUEST_TOOL.name) {
    const extra = Object.keys(args).filter(k => k !== 'summary' && k !== 'id' && k !== 'options');
    if (extra.length) return { result: toolError('unexpected argument(s): ' + extra.join(', ')) };
    // Validate before consuming the in-process rate budget so malformed calls do not use quota.
    try {
      normalizeSummary(args.summary);
      normalizeAttentionId(args.id);
      normalizeOptions(args.options);
    } catch (error) {
      return { result: toolError('hozo_request_attention failed: ' + (error && error.message ? error.message : String(error))) };
    }
    const now = Date.now();
    const limited = rateLimitError(now);
    if (limited) return { result: toolError(limited) };
    try {
      const submitted = appendAttentionRequest(filePath, { summary: args.summary, id: args.id, options: args.options });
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
              options: submitted.event.options ?? null,
              decision: null,
              note: 'Appended to the configured Hozo custom-source JSONL file. Hozo ingests it on a later poll under its own Frame and budget. This call does not return a user decision and does not authorize any action; continue without assuming an answer. If the source has a reply file configured and the Owner chooses an offered option (your options or Hozo-generated value paths), use hozo_wait_for_decision to read that explicit choice.'
            }, null, 2)
          }]
        }
      };
    } catch (error) {
      return { result: toolError('hozo_request_attention failed: ' + (error && error.message ? error.message : String(error))) };
    }
  }

  const extra = Object.keys(args).filter(k => k !== 'attentionId' && k !== 'timeoutSeconds');
  if (extra.length) return { result: toolError('unexpected argument(s): ' + extra.join(', ')) };
  if (!answersPath) return { result: toolError('hozo_wait_for_decision needs the local answer file: start the server with --answers <path> or set HOZO_SOURCE_BRIDGE_ANSWERS. Nothing was requested or approved.') };
  if (args.attentionId === undefined || args.attentionId === null || args.attentionId === '') return { result: toolError('hozo_wait_for_decision requires attentionId') };
  let attentionId;
  try { attentionId = normalizeAttentionId(args.attentionId); } catch (error) { return { result: toolError('hozo_wait_for_decision failed: ' + (error && error.message ? error.message : String(error))) }; }
  let timeoutSeconds = 60;
  if (args.timeoutSeconds !== undefined) {
    if (!Number.isInteger(args.timeoutSeconds) || args.timeoutSeconds < 0 || args.timeoutSeconds > 3600) {
      return { result: toolError('hozo_wait_for_decision failed: timeoutSeconds must be an integer between 0 and 3600') };
    }
    timeoutSeconds = args.timeoutSeconds;
  }
  try {
    const waited = await waitForBridgeAnswer(answersPath, attentionId, { timeoutMs: timeoutSeconds * 1000 });
    return {
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            attentionId,
            decision: waited.answered ? waited.answer : null,
            ...waited,
            note: waited.answered
              ? 'An explicit Owner choice was written to the local reply file (answer.optionSource says whether it came from your options or Hozo-generated value paths). It is a local record, not a general approval or verified source receipt; act only on what the request authorized.'
              : waited.note
          }, null, 2)
        }]
      }
    };
  } catch (error) {
    return { result: toolError('hozo_wait_for_decision failed: ' + (error && error.message ? error.message : String(error))) };
  }
}

async function handleMessage(message) {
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
        instructions: 'Local Source Bridge soft channel. hozo_request_attention asks Hozo to consider a request (optional choices). hozo_wait_for_decision reads an explicit Owner choice only if Hozo is configured with a reply file; a timeout is not rejection. Nothing here approves/executes, intercepts native approvals, or produces a source receipt.'
      }
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    const handled = await handleCall(params);
    if (handled.error) return errorResponse(id, handled.error.code, handled.error.message);
    return { jsonrpc: '2.0', id, result: handled.result };
  }
  return errorResponse(id, -32601, 'Method not found: ' + method);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  // Handle each message independently so a long hozo_wait_for_decision call cannot block
  // initialize/ping/other tools on the same stdio connection; JSON-RPC responses carry ids.
  void (async () => {
    let message;
    try { message = JSON.parse(line); }
    catch { send(errorResponse(null, -32700, 'Parse error')); return; }
    try {
      const response = await handleMessage(message);
      if (response) send(response);
    } catch (error) {
      send(errorResponse(message && message.id, -32603, 'Internal error: ' + (error && error.message ? error.message : String(error))));
    }
  })().catch(() => {});
});
