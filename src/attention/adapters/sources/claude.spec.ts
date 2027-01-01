import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readClaude } from './claude.js';
import { isClaudeReplyableRequest } from '../replies/claude-reply.js';

function line(partial: Record<string, unknown>): string {
  return JSON.stringify({ type: 'assistant', sessionId: 's1', uuid: Math.random().toString(36).slice(2), isSidechain: false, message: { role: 'assistant', stop_reason: 'end_turn', content: [] }, ...partial });
}

function write(dir: string, lines: string[]): string {
  const file = join(dir, 'session.jsonl');
  writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

test('end_turn question becomes decide', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-'));
  write(dir, [line({ message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '需要你确认方案 A 吗？' }] } })]);
  const r = readClaude(dir, {}, { backfill: true });
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].class, 'decide');
  assert.equal(r.requests[0].priority, 2);
});

test('end_turn statement becomes outcome', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-'));
  write(dir, [line({ message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已完成构建。' }] } })]);
  const r = readClaude(dir, {}, { backfill: true });
  assert.equal(r.requests[0].class, 'outcome');
});

test('mid-text 是否 without final question is outcome', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-'));
  write(dir, [line({ message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '结论：是否命中取决于门禁。已修复并验证。' }] } })]);
  const r = readClaude(dir, {}, { backfill: true });
  assert.equal(r.requests[0].class, 'outcome');
});

test('request_approval tool use becomes decide', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-'));
  write(dir, [line({ message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'mcp__agent_os__request_approval', input: { reason: 'deploy' } }] } })]);
  const r = readClaude(dir, {}, { backfill: true });
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].class, 'decide');
});

test('sidechain and subagents are ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-'));
  write(dir, [line({ isSidechain: true, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '需要确认？' }] } })]);
  const r = readClaude(dir, {}, { backfill: true });
  assert.equal(r.requests.length, 0);
});

test('first read without backfill only sets baseline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-'));
  write(dir, [line({ message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已完成。' }] } })]);
  const first = readClaude(dir, {});
  assert.equal(first.requests.length, 0);
});

test('cursor prevents duplicates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-'));
  write(dir, [line({ message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已完成。' }] } })]);
  const first = readClaude(dir, {}, { backfill: true });
  const second = readClaude(dir, first.cursor, { backfill: true });
  assert.equal(first.requests.length, 1);
  assert.equal(second.requests.length, 0);
});

test('backfill scans all transcript files, not only default live window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-all-'));
  for (let i = 0; i < 5; i++) {
    writeFileSync(join(dir, 's' + i + '.jsonl'), line({ uuid: 'all-' + i, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done ' + i }] } }) + '\n');
  }
  const r = readClaude(dir, {}, { backfill: true });
  assert.equal(r.requests.length, 5);
  assert.equal(Object.keys(r.cursor).length, 5);
});

test('maxRequests truncation marks unvisited files so next read resumes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-limit-'));
  for (let i = 0; i < 5; i++) {
    const file = join(dir, 's' + i + '.jsonl');
    writeFileSync(file, line({ uuid: 'lim-' + i, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done ' + i }] } }) + '\n');
    utimesSync(file, new Date(1000 + i * 1000), new Date(1000 + i * 1000));
  }
  const first = readClaude(dir, {}, { backfill: true, maxRequests: 2 });
  assert.equal(first.requests.length, 2);
  assert.ok(Object.values(first.cursor).some(v => v < 0));
  const second = readClaude(dir, first.cursor, {});
  assert.equal(second.requests.length, 3);
  assert.equal(new Set([...first.requests, ...second.requests].map(r => r.id)).size, 5);
});

test('R16 readClaude end_turn item carries session/cwd sourceRef; approval item carries session but stays non-replyable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-sourceref-'));
  const sid = '11111111-1111-4111-8111-111111111111';
  write(dir, [line({ sessionId: sid, cwd: dir, uuid: 'ref-1', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } })]);
  const r = readClaude(dir, {}, { backfill: true });
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].sourceRef?.sessionId, sid);
  assert.equal(r.requests[0].sourceRef?.cwd, dir);
  assert.equal(r.requests[0].sourceRef?.origin, 'transcript-end-turn');
  assert.equal(typeof r.requests[0].sourceRef?.promptId, 'string');
  const d2 = mkdtempSync(join(tmpdir(), 'hozo-claude-sourceref-approval-'));
  write(d2, [line({ sessionId: sid, cwd: d2, message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'mcp__agent_os__request_approval', input: { reason: 'deploy' } }] } })]);
  const ar = readClaude(d2, {}, { backfill: true });
  assert.equal(ar.requests.length, 1);
  assert.equal(ar.requests[0].sourceRef?.sessionId, sid, 'approval snapshot carries its stable session');
  assert.equal(ar.requests[0].sourceRef?.origin, 'transcript-approval');
  assert.equal(isClaudeReplyableRequest(ar.requests[0]), false, 'session identity does not make a transcript approval replyable');
});

test('claude malformed line blocks the cursor; the held record is read after repair', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-cursor-'));
  const file = join(dir, 'session.jsonl');
  const good = line({ message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '需要你确认方案 B 吗？' }] } });
  writeFileSync(file, 'not-json\n' + good + '\n');
  const blocked = readClaude(dir, {}, { backfill: true });
  assert.equal(blocked.requests.length, 0);
  assert.ok(blocked.warnings.length >= 1);
  assert.equal(blocked.cursor[file], 0);
  writeFileSync(file, good + '\n');
  const next = readClaude(dir, blocked.cursor, { backfill: true });
  assert.equal(next.requests.length, 1, 'nothing after the bad line was silently skipped');
});

test('claude trailing half-written line is not consumed until complete', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-tail-'));
  const file = join(dir, 'session.jsonl');
  const firstLine = line({ message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已完成构建。' }] } });
  const secondLine = line({ message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '需要你确认方案 C 吗？' }] } });
  const cut = Math.floor(secondLine.length / 2);
  writeFileSync(file, firstLine + '\n' + secondLine.slice(0, cut));
  const first = readClaude(dir, {}, { backfill: true });
  assert.equal(first.requests.length, 1);
  appendFileSync(file, secondLine.slice(cut) + '\n');
  const second = readClaude(dir, first.cursor, { backfill: true });
  assert.equal(second.requests.length, 1, 'the completed tail is read exactly once');
});
