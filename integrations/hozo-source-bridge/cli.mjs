#!/usr/bin/env node
import { appendAttentionRequest, initAnswerFile, initBridgeFile, MAX_SUMMARY_CHARS, SOURCE_FIELDS, waitForBridgeAnswer } from './bridge.mjs';

function flag(args, name) {
  const i = args.indexOf('--' + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function flags(args, name) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--' + name && i + 1 < args.length) out.push(args[i + 1]);
  }
  return out;
}

function help() {
  console.log([
    'hozo-source-bridge - local Source Bridge for Hozo (request + optional explicit-choice reply)',
    '',
    'Usage:',
    '  node cli.mjs init --file <path> [--answers <path>]     create empty JSONL bridge (and optional answer) file(s)',
    '  node cli.mjs submit --file <path> --summary <text> [--id <id>] [--option <label>]... [--options-json <json>]',
    '  node cli.mjs wait --answers <path> --id <attention-id> [--timeout <seconds>]',
    '  node cli.mjs --help',
    '',
    'The request file must be configured in Hozo as an enabled custom JSONL source and polled once',
    'while empty before the first submit. To let Hozo return an explicit Owner choice, also configure',
    'an append-only reply file on that source (reply.path) and pass --answers to this CLI or the MCP',
    'server. Hozo writes an answer only after the Owner clicks an option; waiting never approves or',
    'executes anything, never bypasses native approvals and is not a source receipt. A timeout means',
    'no answer yet, not rejection.'
  ].join('\n'));
}

const args = process.argv.slice(2);
const cmd = args[0];
try {
  if (!cmd || cmd === '--help' || cmd === '-h') { help(); }
  else if (cmd === 'init') {
    const file = flag(args, 'file') || process.env.HOZO_SOURCE_BRIDGE_FILE;
    const result = initBridgeFile(file);
    const answersArg = flag(args, 'answers') || process.env.HOZO_SOURCE_BRIDGE_ANSWERS;
    const answers = answersArg ? initAnswerFile(answersArg) : undefined;
    console.log(JSON.stringify({
      ok: true,
      ...result,
      ...(answers ? { answers: answers.file } : {}),
      configure: {
        adapter: SOURCE_FIELDS.adapter,
        key: SOURCE_FIELDS.key,
        fields: { summary: SOURCE_FIELDS.summary, status: SOURCE_FIELDS.status },
        backfill: false,
        ...(answers ? { reply: { path: answers.file } } : {}),
        hint: 'Add this file as an enabled custom source (Sources -> Add source), let Hozo poll once while the file is empty, then submit. Add reply.path only when you want explicit Owner choices returned in that local file; it is an append-only outbox, not a source receipt. Existing lines are treated as baseline when backfill is off.'
      }
    }, null, 2));
  } else if (cmd === 'submit') {
    const file = flag(args, 'file') || process.env.HOZO_SOURCE_BRIDGE_FILE;
    const summary = flag(args, 'summary');
    if (summary === undefined) throw new Error('--summary is required');
    const labels = flags(args, 'option');
    const optionsJson = flag(args, 'options-json');
    if (optionsJson !== undefined && labels.length > 0) throw new Error('use either --option or --options-json, not both');
    let options;
    if (optionsJson !== undefined) {
      try { options = JSON.parse(optionsJson); } catch { throw new Error('--options-json must be valid JSON'); }
    } else if (labels.length > 0) {
      options = labels;
    }
    const result = appendAttentionRequest(file, { summary, id: flag(args, 'id'), options });
    console.log(JSON.stringify({
      ok: true,
      file: result.file,
      event: result.event,
      note: 'Appended to the bridge file. Hozo ingests it on a later poll; options only become clickable when that source has a reply file configured. Use wait with --answers to read an explicit Owner choice; a timeout is not a rejection.'
    }, null, 2));
  } else if (cmd === 'wait') {
    const answers = flag(args, 'answers') || process.env.HOZO_SOURCE_BRIDGE_ANSWERS;
    const id = flag(args, 'id');
    if (!answers) throw new Error('wait requires --answers <path> or HOZO_SOURCE_BRIDGE_ANSWERS');
    if (!id) throw new Error('wait requires --id <attention-id>');
    const secondsRaw = flag(args, 'timeout');
    let timeoutMs = 60_000;
    if (secondsRaw !== undefined) {
      const seconds = Number(secondsRaw);
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 3600) throw new Error('--timeout must be 0-3600 seconds');
      timeoutMs = seconds * 1000;
    }
    const result = await waitForBridgeAnswer(answers, id, { timeoutMs });
    console.log(JSON.stringify({ ok: true, attentionId: id, ...result }, null, 2));
  } else {
    help();
    process.exitCode = 2;
  }
} catch (error) {
  console.error('hozo-source-bridge: ' + (error && error.message ? error.message : String(error)));
  process.exitCode = 1;
}
