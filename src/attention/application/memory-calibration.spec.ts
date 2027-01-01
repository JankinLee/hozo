import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { calibrateMemory, inspectMemoryFiles, renderMemoryCalibrationReport } from './memory-calibration.js';
import { attentionMemoryStore } from './file-memory.js';
import type { AttentionRequest, Allocation, LedgerEvent } from '../core/types.js';

function request(id: string, extra: Partial<AttentionRequest> = {}): AttentionRequest {
  return { id, source: 'claude', summary: '同类请求 ' + id, class: 'signal', priority: 1, kind: 'task', ...extra };
}
function alloc(id: string, at: string): Allocation {
  return { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: at };
}
function seedLedger(): LedgerEvent[] {
  const events: LedgerEvent[] = [];
  for (const [id, at] of [['r1', '2026-12-10T00:01:00.000Z'], ['r2', '2026-12-10T00:02:00.000Z']] as const) {
    const req = request(id, { receivedAt: at });
    events.push({ kind: 'request_received', at, request: req });
    events.push({ kind: 'allocation', at, allocation: alloc(id, at) });
    events.push({ kind: 'ignore', at, requestId: id });
  }
  return events;
}

test('memory calibration compares summary-only vs full-request query variants without writing or calling models', () => {
  const events = seedLedger();
  const thirdAt = '2026-12-10T01:00:00.000Z';
  const third = request('r3', {
    receivedAt: thirdAt,
    summary: 'completely different wording',
    sourceRef: { questions: [{ question: '同类请求怎么办？', options: [{ label: '同类请求' }] }] },
  });
  events.push({ kind: 'request_received', at: thirdAt, request: third });
  events.push({ kind: 'allocation', at: thirdAt, allocation: alloc('r3', thirdAt) });
  events.push({ kind: 'defer', at: thirdAt, requestId: 'r3' });
  events.push({ kind: 'memory_exposure', at: thirdAt, requestId: 'r3', stage: 'judge', memoryIds: ['file-memory:index', 'mem_x'] });
  const before = JSON.stringify(events);
  const report = calibrateMemory({ events, now: new Date('2026-12-10T02:00:00.000Z') });
  assert.equal(report.requestsEvaluated, 3);
  assert.equal(JSON.stringify(events), before, 'calibration never mutates the ledger');
  const summaryVariant = report.variants.find(v => v.id === 'summary')!;
  const fullVariant = report.variants.find(v => v.id === 'full-w2')!;
  assert.equal(report.defaultVariant, 'full-w2');
  assert.equal(summaryVariant.hits, 0, 'summary-only misses the third request');
  assert.equal(fullVariant.hits, 1, 'full request fields find the relevant memory for the third request');
  assert.equal(fullVariant.topOverlapWithDefault, 1);
  assert.equal(fullVariant.hitOutcomes.deferred, 1, 'later user outcome is reported as correlation');
  assert.equal(report.exposures.total, 1);
  assert.deepEqual(report.exposures.byStage, { judge: 1 });
  assert.equal(report.exposures.uniqueMemoryIds, 2);
  assert.equal(report.file, null);
  const text = renderMemoryCalibrationReport(report);
  assert.match(text, /offline replay: no model calls, no ledger writes/);
  assert.match(text, /correlation/);
  assert.match(text, /\* full-w2/);
});

test('memory calibration reports the file-memory index caps, stale hints, and lint without creating the directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-memory-calibration-'));
  const ledgerPath = join(dir, 'ledger.jsonl');
  const absent = calibrateMemory({ events: [], ledgerPath, now: new Date() });
  assert.equal(absent.file?.exists, false);
  assert.equal(existsSync(join(dir, 'memory')), false, 'calibration never creates the memory directory');
  const store = attentionMemoryStore(ledgerPath);
  store.save({ name: 'Deploy windows', description: 'prefer small deploy windows', type: 'feedback', content: 'topic body' });
  store.save({ name: 'Standup', description: 'standup is at nine', type: 'project', content: 'notes' });
  const old = Date.now() - 100 * 86400 * 1000;
  writeFileSync(join(dir, 'memory', 'project_old.md'), '---\nname: Old\ndescription: old\ntype: project\nlastWriteAt: ' + old + '\nlastReadAt: ' + old + '\n---\n\nold\n');
  const report = calibrateMemory({ events: [], ledgerPath, now: new Date() });
  const file = report.file!;
  assert.equal(file.exists, true);
  assert.equal(file.indexLines, 3, 'header + 2 indexed entries');
  assert.equal(file.topicFiles, 3);
  assert.equal(file.staleTopics, 1);
  assert.equal(file.injectedEntriesAt320, 2, 'both index entries fit in the 320-char injection');
  assert.ok(file.injectedCharsAt320 <= 320);
  assert.equal(file.lintByKind.unindexed, 1);
  assert.equal(file.lintByKind.stale_memory, 1);
  assert.deepEqual(file.limits, { indexBytes: 25 * 1024, indexLines: 200, topicFiles: 200, contentChars: 4000 });
});


test('metadata-only file scan does not lint memory body paths (observability stays metadata-only)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-memory-scan-'));
  const ledgerPath = join(dir, 'ledger.jsonl');
  const store = attentionMemoryStore(ledgerPath);
  store.save({ name: 'Path memory', description: 'references a path', type: 'project', content: 'see missing/definitely-not-here-xyz.ts' });
  const content = inspectMemoryFiles(ledgerPath, new Date());
  assert.equal(content.lintScope, 'content');
  assert.equal(content.lintByKind.stale_path, 1);
  const metadata = inspectMemoryFiles(ledgerPath, new Date(), { contentLint: false });
  assert.equal(metadata.lintScope, 'metadata');
  assert.equal(metadata.lintByKind.stale_path, undefined, 'metadata scan never lints body text');
  assert.equal(metadata.indexLines, content.indexLines);
  assert.equal(metadata.injectedEntriesAt320, content.injectedEntriesAt320);
});
