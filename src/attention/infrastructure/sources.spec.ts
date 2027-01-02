import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { addSource, enableSource, isSourceEnabled, loadSources, removeSource } from './sources.js';

test('sources default to disabled', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'hozo-src-')), 'sources.yaml');
  const file = loadSources(path);
  assert.equal(file.sources.codex.enabled, false);
  assert.equal(file.sources.codex.consentAt, null);
  assert.equal(file.sources.dsh.enabled, false);
});

test('isSourceEnabled reflects persisted enabled state', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'hozo-src-')), 'sources.yaml');
  assert.equal(isSourceEnabled('claude', path), false);
  enableSource('claude', true, path);
  assert.equal(isSourceEnabled('claude', path), true);
});

test('enable requires confirmation', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'hozo-src-')), 'sources.yaml');
  assert.throws(() => enableSource('codex', false, path), /confirmation/);
});

test('enable persists consent', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'hozo-src-')), 'sources.yaml');
  const file = enableSource('codex', true, path);
  assert.equal(file.sources.codex.enabled, true);
  assert.ok(file.sources.codex.consentAt);
  const loaded = loadSources(path);
  assert.equal(loaded.sources.codex.enabled, true);
});

test('remove requires confirmation and persists', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'hozo-src-')), 'sources.yaml');
  enableSource('codex', true, path);
  assert.throws(() => removeSource('codex', false, path), /confirmation/);
  removeSource('codex', true, path);
  assert.equal(loadSources(path).sources.codex.enabled, false);
});

test('unknown source is rejected', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'hozo-src-')), 'sources.yaml');
  assert.throws(() => enableSource('nope', true, path), /unknown source/);
});

test('addSource creates an enabled custom source', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'hozo-src-')), 'sources.yaml');
  const file = addSource({
    id: 'agentos',
    path: 'C:/tmp/inbox.json',
    adapter: 'json_array',
    key: 'dispatchId',
    fields: { summary: 'objective', status: 'status' },
    backfill: true,
  }, path);
  assert.equal(file.sources.agentos.enabled, true);
  assert.equal(file.sources.agentos.paths[0], 'C:/tmp/inbox.json');
  assert.equal(file.sources.agentos.key, 'dispatchId');
  const loaded = loadSources(path);
  assert.equal(loaded.sources.agentos.adapter, 'json_array');
  assert.equal(loaded.sources.agentos.backfill, true);
});

test('addSource rejects duplicates and invalid ids', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'hozo-src-')), 'sources.yaml');
  addSource({ id: 'agentos', path: 'x', key: 'id' }, path);
  assert.throws(() => addSource({ id: 'agentos', path: 'y', key: 'id' }, path), /already exists/);
  assert.throws(() => addSource({ id: 'Bad Id', path: 'x', key: 'id' }, path), /invalid source id/);
});

test('addSource persists an explicit local reply file and only accepts an absolute path distinct from the read path', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-src-reply-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'sources.yaml');
  const readPath = join(dir, 'bridge.jsonl');
  const replyPath = join(dir, 'replies.jsonl');
  const file = addSource({ id: 'agent-bridge', path: readPath, adapter: 'jsonl', key: 'attentionId', reply: { path: replyPath } }, path);
  assert.deepEqual(file.sources['agent-bridge'].reply, { path: replyPath });
  assert.deepEqual(loadSources(path).sources['agent-bridge'].reply, { path: replyPath });
  assert.throws(() => addSource({ id: 'relative-reply', path: readPath, adapter: 'jsonl', key: 'attentionId', reply: { path: 'replies.jsonl' } }, path), /reply path must be absolute/);
  assert.throws(() => addSource({ id: 'same-reply', path: readPath, adapter: 'jsonl', key: 'attentionId', reply: { path: readPath } }, path), /reply path must differ/);
});

test('addSource rejects hard-link and cross-source reply/read collisions, and case aliases on case-insensitive platforms', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-src-alias-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'sources.yaml');
  const readPath = join(dir, 'bridge.jsonl');
  writeFileSync(readPath, '');
  const hardlink = join(dir, 'hardlink.jsonl');
  linkSync(readPath, hardlink);
  assert.throws(() => addSource({ id: 'alias-a', path: readPath, adapter: 'jsonl', key: 'attentionId', reply: { path: hardlink } }, path), /reply path must differ from every source read path/);

  const replyPath = join(dir, 'replies.jsonl');
  addSource({ id: 'alias-a', path: readPath, adapter: 'jsonl', key: 'attentionId', reply: { path: replyPath } }, path);
  assert.throws(() => addSource({ id: 'alias-b', path: replyPath, adapter: 'jsonl', key: 'attentionId' }, path), /reply path must differ from every source read path/);

  if (process.platform === 'win32' || process.platform === 'darwin') {
    const upper = join(dir, 'BRIDGE.JSONL');
    assert.throws(() => addSource({ id: 'alias-case', path: readPath, adapter: 'jsonl', key: 'attentionId', reply: { path: upper } }, path), /reply path must differ from every source read path/);
  }
});

test('addSource rejects a symlink reply target or one inside a source read directory', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-src-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'sources.yaml');
  const readDir = join(dir, 'read');
  const readPath = join(readDir, 'bridge.jsonl');
  const otherRead = join(dir, 'other.jsonl');
  writeFileSync(otherRead, '');
  mkdirSync(readDir, { recursive: true });
  writeFileSync(readPath, '');
  addSource({ id: 'dir-source', path: readDir, adapter: 'jsonl', key: 'id' }, path);
  assert.throws(() => addSource({ id: 'inside-dir', path: otherRead, adapter: 'jsonl', key: 'attentionId', reply: { path: join(readDir, 'replies.jsonl') } }, path), /reply path must not be inside a source read directory/);
  assert.throws(() => addSource({ id: 'inside-dotdot-name', path: otherRead, adapter: 'jsonl', key: 'attentionId', reply: { path: join(readDir, '..hidden.jsonl') } }, path), /reply path must not be inside a source read directory/);
  const link = join(dir, 'link-replies.jsonl');
  try { symlinkSync(readPath, link, 'file'); } catch { t.skip('symlink creation unavailable'); return; }
  assert.throws(() => addSource({ id: 'symlink-reply', path: otherRead, adapter: 'jsonl', key: 'attentionId', reply: { path: link } }, path), /reply path must not be a symbolic link/);
});
