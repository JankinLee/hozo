import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isExcluded, loadDaemonConfig } from './daemon.js';

test('loadDaemonConfig reads interval and excludes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-'));
  const path = join(dir, 'daemon.yaml');
  writeFileSync(path, 'intervalSeconds: 10\nexcludeCwd:\n  - C:/Proj/hozo\nexcludeSessionIds:\n  - s1\n');
  const cfg = loadDaemonConfig(path);
  assert.equal(cfg.intervalSeconds, 10);
  assert.deepEqual(cfg.excludeCwd, ['C:/Proj/hozo']);
  assert.deepEqual(cfg.excludeSessionIds, ['s1']);
});

test('loadDaemonConfig defaults when missing', () => {
  const cfg = loadDaemonConfig(join(tmpdir(), 'no-such-daemon.yaml'));
  assert.equal(cfg.intervalSeconds, 30);
  assert.equal(cfg.prepareLlm, true);
  assert.equal(cfg.judgeLlm, true);
  assert.deepEqual(cfg.excludeCwd, []);
});

test('isExcluded matches session id and cwd prefix', () => {
  const cfg = { intervalSeconds: 30, excludeCwd: ['C:/Proj/hozo'], excludeSessionIds: ['s1'], prepareLlm: false, judgeLlm: false };
  assert.equal(isExcluded({ session_id: 's1' }, cfg), true);
  assert.equal(isExcluded({ cwd: 'C:\\Proj\\hozo\\src' }, cfg), true);
  assert.equal(isExcluded({ cwd: 'C:/Proj/hozo-other' }, cfg), false);
  assert.equal(isExcluded({ cwd: 'C:/Proj/other' }, cfg), false);
});
