#!/usr/bin/env node
import { appendAttentionRequest, initBridgeFile, MAX_SUMMARY_CHARS, SOURCE_FIELDS } from './bridge.mjs';

function flag(args, name) {
  const i = args.indexOf('--' + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function help() {
  console.log([
    'hozo-source-bridge - local submit-only Source Bridge for Hozo',
    '',
    'Usage:',
    '  node cli.mjs init --file <path>                   create an empty JSONL bridge file',
    '  node cli.mjs submit --file <path> --summary <text> [--id <id>]',
    '  node cli.mjs --help',
    '',
    'The file must be configured in Hozo as an enabled custom JSONL source and polled once',
    'while empty before the first submit. This tool only appends a request; it returns no user',
    'decision and cannot approve, execute or write anything back to a source.'
  ].join('\n'));
}

const args = process.argv.slice(2);
const cmd = args[0];
try {
  if (!cmd || cmd === '--help' || cmd === '-h') { help(); }
  else if (cmd === 'init') {
    const file = flag(args, 'file') || process.env.HOZO_SOURCE_BRIDGE_FILE;
    const result = initBridgeFile(file);
    console.log(JSON.stringify({
      ok: true,
      ...result,
      configure: {
        adapter: SOURCE_FIELDS.adapter,
        key: SOURCE_FIELDS.key,
        fields: { summary: SOURCE_FIELDS.summary, status: SOURCE_FIELDS.status },
        backfill: false,
        hint: 'Add this file as an enabled custom source (Sources -> Add source), let Hozo poll once while the file is empty, then submit. Existing lines are treated as baseline when backfill is off.'
      }
    }, null, 2));
  } else if (cmd === 'submit') {
    const file = flag(args, 'file') || process.env.HOZO_SOURCE_BRIDGE_FILE;
    const summary = flag(args, 'summary');
    if (summary === undefined) throw new Error('--summary is required');
    const result = appendAttentionRequest(file, { summary, id: flag(args, 'id') });
    console.log(JSON.stringify({
      ok: true,
      file: result.file,
      event: result.event,
      note: 'Appended to the bridge file. Hozo ingests it on a later poll; this does not return a user decision.'
    }, null, 2));
  } else {
    help();
    process.exitCode = 2;
  }
} catch (error) {
  console.error('hozo-source-bridge: ' + (error && error.message ? error.message : String(error)));
  process.exitCode = 1;
}
