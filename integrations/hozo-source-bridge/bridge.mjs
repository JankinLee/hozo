import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

/** Maximum display-preview length accepted from the agent. Hozo's generic source adapter also caps summary at 400 chars. */
export const MAX_SUMMARY_CHARS = 400;
export const BRIDGE_STATUS = 'pending';

function requireFilePath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('a JSONL bridge file path is required');
  return resolve(filePath.trim());
}

function assertRegularFile(file) {
  if (existsSync(file) && !statSync(file).isFile()) throw new Error('bridge path is not a regular file: ' + file);
}

/** Create an empty JSONL file so Hozo's custom source can baseline before the first request is appended. */
export function initBridgeFile(filePath) {
  const file = requireFilePath(filePath);
  const existed = existsSync(file);
  assertRegularFile(file);
  if (!existed) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '', 'utf8');
  }
  return { file, created: !existed };
}

export function newAttentionId() {
  return 'bridge-' + Date.now().toString(36) + '-' + randomBytes(4).toString('hex');
}

export function normalizeSummary(input) {
  if (typeof input !== 'string') throw new Error('summary must be a string');
  const text = input.replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('summary is required');
  if (text.length > MAX_SUMMARY_CHARS) {
    throw new Error('summary is limited to ' + MAX_SUMMARY_CHARS + ' characters; shorten it and do not split a request into a loop');
  }
  return text;
}

export function normalizeAttentionId(input) {
  if (input === undefined || input === null || input === '') return newAttentionId();
  if (typeof input !== 'string') throw new Error('id must be a string when provided');
  const id = input.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) {
    throw new Error('id must be 1-80 chars of letters, digits, dot, underscore or dash, starting with a letter or digit');
  }
  return id;
}

function appendTrailingNewlineIfNeeded(file) {
  if (!existsSync(file)) return '';
  const size = statSync(file).size;
  if (size === 0) return '';
  const fd = openSync(file, 'r');
  try {
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] === 0x0a ? '' : '\n';
  } finally { closeSync(fd); }
}

/**
 * Append one request-attention entry for Hozo's existing read-only custom JSONL source.
 * Only attentionId, status and a sanitized summary are written; callers must never pass secrets,
 * credentials, raw tool arguments or private transcripts in the summary.
 */
export function appendAttentionRequest(filePath, input = {}) {
  const file = requireFilePath(filePath);
  assertRegularFile(file);
  const summary = normalizeSummary(input && input.summary);
  const attentionId = normalizeAttentionId(input && input.id);
  if (!existsSync(file)) initBridgeFile(file);
  const event = { attentionId, status: BRIDGE_STATUS, summary };
  appendFileSync(file, appendTrailingNewlineIfNeeded(file) + JSON.stringify(event) + '\n', 'utf8');
  return { file, event };
}

export const SOURCE_FIELDS = Object.freeze({ adapter: 'jsonl', key: 'attentionId', summary: 'summary', status: 'status' });
