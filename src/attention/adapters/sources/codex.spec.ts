import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readCodex } from './codex.js';

function fixture(dir: string): string {
  const file = join(dir, 'rollout-2026-01-01.jsonl');
  writeFileSync(file, [
    JSON.stringify({ type: 'session_meta', payload: { session_id: 's1', id: 'thread-s1' } }),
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
  assert.equal(first.requests[0].sourceRef?.sessionId, 's1', 'Codex snapshot carries its stable session');
  assert.equal(first.requests[0].sourceRef?.threadId, 'thread-s1', 'Codex 0.179.0 rollout session_meta.payload.id supplies the app-server thread id');
  assert.equal(first.requests[0].sourceRef?.origin, 'transcript-turn-end');
  assert.equal(first.requests[0].sourceRef?.turnId, 't1');
  assert.equal(first.requests[0].sourceRef?.transcriptEvent, 'task_complete');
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
  assert.equal(second.requests[0].sourceRef?.sessionId, 's1', 'incremental read recovers session_meta from before the cursor');
  assert.equal(second.requests[0].sourceRef?.threadId, 'thread-s1', 'incremental read also recovers the thread id from the earlier session_meta');
  assert.equal(second.requests[0].sourceRef?.transcriptEvent, 'turn_aborted');
});

test('rollout session_meta id vs session_id: card id keeps session_id, threadId uses payload.id (fork-like shape)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-'));
  try {
    const file = join(dir, 'rollout-fork.jsonl');
    writeFileSync(file, [
      JSON.stringify({ type: 'session_meta', payload: { session_id: 'session-tree', id: 'thread-new' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'done' } }),
    ].join('\n') + '\n');
    const read = readCodex(dir, {}, { backfill: true });
    assert.equal(read.requests.length, 1);
    assert.equal(read.requests[0].id, 'codex:session-tree:t1:complete', 'card id stays keyed by session_id for compatibility');
    assert.equal(read.requests[0].sourceRef?.sessionId, 'session-tree');
    assert.equal(read.requests[0].sourceRef?.threadId, 'thread-new', 'reply target uses the rollout thread id, never the parent/fork source');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy rollout without session_meta.id keeps threadId absent (mapping is left to the live attacher)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-'));
  try {
    const file = join(dir, 'rollout-legacy.jsonl');
    writeFileSync(file, [
      JSON.stringify({ type: 'session_meta', payload: { session_id: 's-old' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't-old', last_agent_message: 'legacy' } }),
    ].join('\n') + '\n');
    const read = readCodex(dir, {}, { backfill: true });
    assert.equal(read.requests.length, 1);
    assert.equal(read.requests[0].id, 'codex:s-old:t-old:complete');
    assert.equal(read.requests[0].sourceRef?.sessionId, 's-old');
    assert.equal(Object.prototype.hasOwnProperty.call(read.requests[0].sourceRef ?? {}, 'threadId'), false, 'missing thread id is never guessed');
    assert.equal(read.requests[0].sourceRef?.origin, 'transcript-turn-end');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('first read without backfill only sets baseline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-'));
  const file = fixture(dir);
  const first = readCodex(dir, {});
  assert.equal(first.requests.length, 0);
  appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't2', last_agent_message: 'new' } }) + '\n');
  const second = readCodex(dir, first.cursor);
  assert.equal(second.requests.length, 1);
  assert.equal(second.requests[0].sourceRef?.sessionId, 's1', 'baseline read still recovers the session for later turns');
});

test('malformed lines block the cursor instead of being skipped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-'));
  const file = join(dir, 'rollout-bad.jsonl');
  const good = JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'x' } });
  writeFileSync(file, 'not-json\n' + good + '\n');
  const blocked = readCodex(dir, {}, { backfill: true });
  assert.equal(blocked.requests.length, 0, 'the good line after the bad line is held, not silently passed');
  assert.ok(blocked.warnings.length >= 1);
  assert.equal(blocked.cursor[file], 0, 'cursor stays on the malformed line');
  writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { session_id: 's1' } }) + '\n' + good + '\n');
  const next = readCodex(dir, blocked.cursor, { backfill: true });
  assert.equal(next.requests.length, 1, 'after repair the previously blocked record is read');
  assert.equal(next.requests[0].id, 'codex:s1:t1:complete');
});

test('a partially written trailing line waits until it is complete', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-'));
  const file = join(dir, 'rollout-partial.jsonl');
  const meta = JSON.stringify({ type: 'session_meta', payload: { session_id: 's9' } });
  const whole = JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't2', last_agent_message: 'done later' } });
  const cut = Math.floor(whole.length / 2);
  writeFileSync(file, meta + '\n' + whole.slice(0, cut));
  const blocked = readCodex(dir, {}, { backfill: true });
  assert.equal(blocked.requests.length, 0, 'a half-written tail is not consumed');
  appendFileSync(file, whole.slice(cut) + '\n');
  const next = readCodex(dir, blocked.cursor, { backfill: true });
  assert.equal(next.requests.length, 1, 'once completed, the record is read exactly once');
  assert.equal(next.requests[0].summary, 'done later');
});
