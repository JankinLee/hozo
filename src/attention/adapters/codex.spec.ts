import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readCodex } from './codex.js';

function fixture(dir: string): string {
  const file = join(dir, 'rollout-2026-01-01.jsonl');
  writeFileSync(file, [
    JSON.stringify({ type: 'session_meta', payload: { session_id: 's1' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'done' } }),
  ].join('\n') + '\n');
  return file;
}

test('reads task_complete once and advances cursor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-'));
  fixture(dir);
  const first = readCodex(dir, {}, { backfill: true });
  assert.equal(first.requests.length, 1);
  assert.equal(first.requests[0].id, 'codex:s1:t1:complete');
  assert.equal(first.requests[0].summary, 'done');
  const second = readCodex(dir, first.cursor, { backfill: true });
  assert.equal(second.requests.length, 0);
});

test('appended turn_aborted is read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-'));
  const file = fixture(dir);
  const first = readCodex(dir, {}, { backfill: true });
  appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't2' } }) + '\n');
  const second = readCodex(dir, first.cursor, { backfill: true });
  assert.equal(second.requests.length, 1);
  assert.equal(second.requests[0].class, 'signal');
  assert.equal(second.requests[0].kind, 'error');
});

test('first read without backfill only sets baseline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-'));
  const file = fixture(dir);
  const first = readCodex(dir, {});
  assert.equal(first.requests.length, 0);
  appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't2', last_agent_message: 'new' } }) + '\n');
  const second = readCodex(dir, first.cursor);
  assert.equal(second.requests.length, 1);
});

test('malformed lines are warnings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-'));
  const file = join(dir, 'rollout-bad.jsonl');
  writeFileSync(file, 'not-json\n' + JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'x' } }) + '\n');
  const result = readCodex(dir, {}, { backfill: true });
  assert.equal(result.requests.length, 1);
  assert.ok(result.warnings.length >= 1);
});
