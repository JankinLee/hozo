import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

/** Maximum display-preview length accepted from the agent. Hozo's generic source adapter also caps summary at 400 chars. */
export const MAX_SUMMARY_CHARS = 400;
export const BRIDGE_STATUS = 'pending';
export const MAX_OPTIONS = 6;
export const MAX_OPTION_ID_CHARS = 40;
export const MAX_OPTION_LABEL_CHARS = 120;
export const MAX_OPTION_DESCRIPTION_CHARS = 300;
export const OPTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Schema of the local answer lines Hozo appends when an Owner explicitly selects an option. */
export const ANSWER_SCHEMA = 'hozo.bridgeChoice.v1';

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

function cleanOptionText(value, max, what) {
  if (typeof value !== 'string') throw new Error(what + ' must be a string');
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) throw new Error(what + ' is required');
  if (text.length > max) throw new Error(what + ' is limited to ' + max + ' characters');
  return text;
}

/**
 * Validate structured choices for a request. Accepts strings (label only, stable auto ids o1..)
 * or objects { id?, label, description? }. Returns undefined when no options were given.
 * Hozo only renders these as clickable when the source has an Owner-configured reply file.
 */
export function normalizeOptions(input) {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input)) throw new Error('options must be an array');
  if (input.length === 0) return undefined;
  if (input.length > MAX_OPTIONS) throw new Error('options are limited to ' + MAX_OPTIONS + ' choices');
  const seen = new Set();
  const out = [];
  for (let i = 0; i < input.length; i++) {
    const raw = input[i];
    const obj = typeof raw === 'string' ? { label: raw } : raw;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('option ' + (i + 1) + ' must be a label string or an object');
    const label = cleanOptionText(obj.label, MAX_OPTION_LABEL_CHARS, 'option label');
    const id = obj.id === undefined || obj.id === null || obj.id === ''
      ? 'o' + (i + 1)
      : cleanOptionText(obj.id, MAX_OPTION_ID_CHARS + 1, 'option id');
    if (id.length > MAX_OPTION_ID_CHARS || !OPTION_ID_PATTERN.test(id)) {
      throw new Error('option id must start with a letter or digit and use only letters, digits, dot, underscore or dash');
    }
    if (seen.has(id)) throw new Error('duplicate option id: ' + id);
    seen.add(id);
    const description = obj.description === undefined || obj.description === null || obj.description === ''
      ? undefined
      : cleanOptionText(obj.description, MAX_OPTION_DESCRIPTION_CHARS, 'option description');
    out.push({ id, label, ...(description ? { description } : {}) });
  }
  return out;
}

/** Create an empty answer file that Hozo can append explicit Owner choices to. */
export function initAnswerFile(filePath) {
  return initBridgeFile(filePath);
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
 * attentionId, status, a sanitized summary and optional structured options are written; callers
 * must never pass secrets, credentials, raw tool arguments or private transcripts.
 */
export function appendAttentionRequest(filePath, input = {}) {
  const file = requireFilePath(filePath);
  assertRegularFile(file);
  const summary = normalizeSummary(input && input.summary);
  const attentionId = normalizeAttentionId(input && input.id);
  const options = normalizeOptions(input && input.options);
  if (!existsSync(file)) initBridgeFile(file);
  const event = { attentionId, status: BRIDGE_STATUS, summary, ...(options ? { options } : {}) };
  appendFileSync(file, appendTrailingNewlineIfNeeded(file) + JSON.stringify(event) + '\n', 'utf8');
  return { file, event };
}

/**
 * Read explicit Owner choices appended by Hozo to the configured local reply file. Missing files
 * are not errors while waiting; malformed/foreign lines are counted and ignored.
 */
export function readBridgeAnswers(filePath) {
  const file = requireFilePath(filePath);
  assertRegularFile(file);
  if (!existsSync(file)) return { file, exists: false, answers: [], malformed: 0 };
  const answers = [];
  let malformed = 0;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (!item || typeof item !== 'object' || Array.isArray(item) || item.schema !== ANSWER_SCHEMA || typeof item.requestId !== 'string' || typeof item.optionId !== 'string') {
        malformed++;
        continue;
      }
      answers.push(item);
    } catch {
      malformed++;
    }
  }
  return { file, exists: true, answers, malformed };
}

/** Find the answer for a bridge attentionId. Hozo writes sourceRef.dispatchId into sourceKey. */
export function findBridgeAnswer(answers, attentionId) {
  return answers.find(a => a && (a.sourceKey === attentionId || a.attentionId === attentionId)) ?? null;
}

/**
 * Wait for Hozo to write an explicit Owner choice for this attentionId. A timeout is "no answer
 * yet", never rejection, approval or a source receipt. The caller remains responsible for acting
 * on the choice and for any native approval it still needs.
 */
export async function waitForBridgeAnswer(filePath, attentionId, opts = {}) {
  if (!attentionId) throw new Error('attentionId is required');
  const id = normalizeAttentionId(attentionId);
  const file = requireFilePath(filePath);
  assertRegularFile(file);
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 0 ? Math.min(opts.timeoutMs, 3_600_000) : 60_000;
  const pollMs = Number.isFinite(opts.pollIntervalMs) && opts.pollIntervalMs > 0 ? Math.min(opts.pollIntervalMs, 10_000) : 500;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = readBridgeAnswers(file);
    const answer = findBridgeAnswer(state.answers, id);
    if (answer) return { answered: true, answer, file: state.file, malformed: state.malformed };
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        answered: false,
        answer: null,
        file: state.file,
        note: 'No answer was written before the timeout. The request may still be pending, deferred or ignored by Hozo; this is not a rejection and does not authorize any action.'
      };
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, remaining)));
  }
}

export const SOURCE_FIELDS = Object.freeze({ adapter: 'jsonl', key: 'attentionId', summary: 'summary', status: 'status' });
