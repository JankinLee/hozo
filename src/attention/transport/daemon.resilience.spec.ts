import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeFrame } from '../application/bootstrap.js';
import { Ledger } from '../infrastructure/ledger.js';
import { startAttentionDaemon } from './daemon.js';
import { statusPayload } from './ui-read-model.js';

test('corrupt sources.yaml is recorded on the heartbeat instead of crashing the daemon; status stays readable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-daemon-bad-sources-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  const heartbeatPath = join(dir, 'daemon.json');
  writeFrame(framePath, { goal: 'g', doneWhen: 'd', never: ['noise'] });
  writeFileSync(sourcesPath, 'version: 1\nsources: [broken\n', 'utf8');
  const daemon = await startAttentionDaemon({
    token: 't', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath, spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 30, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false },
  });
  try {
    let heartbeat: any = {};
    for (let i = 0; i < 40; i++) {
      heartbeat = JSON.parse(readFileSync(heartbeatPath, 'utf8'));
      if (heartbeat.lastTickError) break;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(heartbeat.running, true, 'the daemon is still running');
    assert.equal(typeof heartbeat.lastTickError, 'string');
    assert.ok(heartbeat.lastTickError.length > 0, 'the bad sources.yaml error is visible on the heartbeat: ' + JSON.stringify(heartbeat));
    const status: any = statusPayload(new Ledger(ledgerPath), framePath, heartbeatPath, sourcesPath);
    assert.equal(status.sources.length, 0);
    assert.equal(typeof status.sourcesError, 'string');
    assert.ok(status.sourcesError.length > 0, 'status reports the source configuration error without throwing');
  } finally {
    await daemon.close();
  }
});
