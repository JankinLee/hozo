import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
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

