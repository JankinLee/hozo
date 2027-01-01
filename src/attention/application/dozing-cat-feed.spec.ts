import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { feedRowToAttentionRequest, parseDozingCatFeed, previewDozingCatFeed } from './dozing-cat-feed.js';

const feed = [
  '# Inbox Signal Feed', '',
  '| # | 状态 | 价值级别 | 建议消费形态 | 标题 | URL | 来源 | 来源层级 | 信号类型 | DC相关域 | 发现时间 | 淘汰理由 |',
  '|---|---|---|---|---|---|---|---|---|---|---|---|',
  '| 1 | pending | ⭐⭐⭐⭐ | 常规 ingest | New Paper A | https://example.org/a | arxiv | 原始论文 | new-paper | agent-harness | 2026-12-20 | — |',
  '| 2 | ingested | ⭐⭐⭐ | 笔记注入 ✅ | Consumed B | https://example.org/b | arxiv | 原始论文 | new-paper | memory | 2026-12-20 | — |',
  '| 3 | pending | ⭐⭐⭐ | 笔记注入 | Another Signal | https://example.org/c | 官网 | 官网 | new-tool | skill | 2026-12-21 | — |',
  '| 4 | rejected | ⭐⭐ | — | Rejected D | https://example.org/d | GitHub | 官网 | new-tool | tool | 2026-12-21 | 价值过低 |',
].join('\n');

test('Dozing-cat FEED parser reads the table and only pending rows become non-Agent requests', () => {
  const parsed = parseDozingCatFeed(feed);
  assert.equal(parsed.rows.length, 4);
  assert.deepEqual(parsed.warnings, []);
  assert.equal(parsed.rows.filter(r => r.status === 'pending').length, 2);
  const req = feedRowToAttentionRequest(parsed.rows[0]);
  assert.equal(req.source, 'dozing-cat-feed');
  assert.equal(req.class, 'decide');
  assert.equal(req.priority, 1);
  assert.equal(req.kind, 'decision');
  assert.match(req.summary, /Dozing-cat FEED 待审：New Paper A/);
  assert.deepEqual(req.evidenceRefs, ['https://example.org/a']);
  assert.equal(req.sourceRef?.row, '1');
  assert.equal(req.sourceRef?.status, 'pending');
  assert.match(String(req.id), /^dozing-cat-feed:[0-9a-f]{12}$/);
  const reqAgain = feedRowToAttentionRequest(parsed.rows[0]);
  assert.equal(reqAgain.id, req.id, 'id is stable for the same row identity');
  const other = feedRowToAttentionRequest(parsed.rows[2]);
  assert.notEqual(other.id, req.id);
  assert.equal(req.summary.includes('https://'), false, 'summary stays a title, URL is separate evidence');
});

test('FEED preview is read-only, reports the gap, and emits no request for non-pending rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dc-feed-'));
  const file = join(dir, 'FEED.md');
  writeFileSync(file, feed);
  const before = readFileSync(file, 'utf8');
  const preview = previewDozingCatFeed(file);
  assert.equal(preview.readOnly, true);
  assert.equal(preview.totalRows, 4);
  assert.equal(preview.pendingRows, 2);
  assert.equal(preview.requests.length, 2);
  assert.equal(preview.requests.every(r => r.source === 'dozing-cat-feed'), true);
  assert.match(preview.sourceGap, /no live Dozing-cat Feed\/Inbox entry is connected/);
  assert.match(preview.sourceGap, /no return path/);
  assert.equal(readFileSync(file, 'utf8'), before, 'preview never modifies the source FEED');
  const consumed = feed.replace(/\| pending \|/g, '| ingested |');
  const none = parseDozingCatFeed(consumed);
  assert.equal(none.rows.filter(r => r.status === 'pending').length, 0);
});

test('FEED parser reports missing headers and skips malformed rows without inventing requests', () => {
  assert.match(parseDozingCatFeed('# no table').warnings[0], /no FEED table header/);
  const malformed = [
    '| # | 状态 | 标题 | URL |', '|---|---|---|---|', '| 1 | pending |', '| 2 | pending | Valid title | https://example.org/x |',
  ].join('\n');
  const parsed = parseDozingCatFeed(malformed);
  assert.equal(parsed.rows.length, 1);
  assert.match(parsed.rows[0].title, /Valid title/);
  assert.ok(parsed.warnings.length >= 1);
});
