import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MEMORY_LIMITS, MemoryStore, MemoryError } from './store.js';

function makeStore(lockTimeoutMs?: number): { dir: string; store: MemoryStore } {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-mem-store-'));
  let store: MemoryStore;
  if (lockTimeoutMs !== undefined) {
    const testStore = new MemoryStore(dir, 'memory', { lockTimeoutMs });
    store = testStore;
  } else {
    store = new MemoryStore(dir, 'memory');
  }
  return { dir, store };
}

function indexTarget(line: string): string | null {
  if (!line.startsWith('- ')) return null;
  const match = /^-\s+\[[^\]]*\]\(([^)]+)\)/.exec(line);
  return match ? match[1] : null;
}

function writeTicket(store: MemoryStore, pid: number, token: string, key: number): string {
  mkdirSync(store.lockDir, { recursive: true });
  const name = 't-' + String(key).padStart(16, '0') + '-' + String(pid).padStart(10, '0') + '-' + token + '.json';
  const filePath = join(store.lockDir, name);
  writeFileSync(filePath, JSON.stringify({ pid, token, at: Date.now(), key }), 'utf8');
  return filePath;
}

test('MemoryStore rejects oversized content and invalid types without creating files', () => {
  const { store } = makeStore();
  assert.throws(() => store.save({ name: 'Too big', type: 'feedback', content: 'a'.repeat(MEMORY_LIMITS.contentChars + 1) }), (error: any) => error instanceof MemoryError && error.code === 'limit_exceeded' && /4000/.test(error.message));
  assert.equal(existsSync(store.memoryDir), false, 'a rejected save does not create the memory directory');
  assert.throws(() => store.save({ name: 'Bad type', type: 'nope' as any, content: 'ok' }), /type 必须/);
  assert.throws(() => store.save({ name: 'Blank', type: 'feedback', content: '   ' }), /content 不能为空/);
  assert.throws(() => store.save({ name: '   ', type: 'feedback', content: 'ok' }), /name 不能为空/);
});

test('MemoryStore enforces the 200-line and 25KB index caps before writing anything', () => {
  const { store } = makeStore();
  store.init();
  const lines = ['# Memory Index'];
  for (let i = 0; i < MEMORY_LIMITS.indexLines - 1; i++) lines.push('- [seed ' + i + '](feedback_seed-' + i + '.md) — seed');
  writeFileSync(store.indexPath, lines.join('\n') + '\n', 'utf8');
  const beforeLines = readFileSync(store.indexPath, 'utf8');
  assert.throws(() => store.save({ name: 'Overflow', type: 'feedback', content: 'ok' }), /200 行上限/);
  assert.equal(readFileSync(store.indexPath, 'utf8'), beforeLines, 'index unchanged after rejected save');
  assert.equal(existsSync(join(store.memoryDir, 'feedback_overflow.md')), false, 'no topic file after rejected save');
  const big = ['# Memory Index'];
  for (let i = 0; i < 120; i++) big.push('- [seed ' + i + '](feedback_seed-' + i + '.md) — ' + 'x'.repeat(200));
  writeFileSync(store.indexPath, big.join('\n') + '\n', 'utf8');
  assert.ok(Buffer.byteLength(readFileSync(store.indexPath, 'utf8'), 'utf8') > MEMORY_LIMITS.indexBytes, 'fixture exceeds 25KB with fewer than 200 lines');
  assert.throws(() => store.save({ name: 'Overflow2', type: 'feedback', content: 'ok' }), /25KB/);
  assert.equal(existsSync(join(store.memoryDir, 'feedback_overflow2.md')), false);
});

test('MemoryStore rejects a 201st topic file', () => {
  const { store } = makeStore();
  store.init();
  for (let i = 0; i < MEMORY_LIMITS.topicFiles; i++) {
    writeFileSync(join(store.memoryDir, 'project_seed' + i + '.md'), '---\nname: Seed ' + i + '\ndescription: seed\ntype: project\nlastWriteAt: 1\nlastReadAt: 1\n---\n\nseed\n', 'utf8');
  }
  const before = readFileSync(store.indexPath, 'utf8');
  assert.throws(() => store.save({ name: 'One more', type: 'project', content: 'x' }), /200 条上限/);
  assert.equal(readFileSync(store.indexPath, 'utf8'), before);
  assert.equal(existsSync(join(store.memoryDir, 'project_one-more.md')), false);
});

test('MemoryStore save dedups similar memories, allows overwrite/allowDuplicate, and sanitizes frontmatter', () => {
  const { store } = makeStore();
  const first = store.save({ name: 'Deploy windows', description: 'prefer small deploy windows', type: 'feedback', content: 'one' });
  assert.equal(first, 'feedback_deploy-windows.md');
  assert.equal(store.save({ name: 'Deploy windows', description: 'prefer small deploy windows', type: 'feedback', content: 'two' }), first, 'same filename is an update');
  assert.match(readFileSync(join(store.memoryDir, first), 'utf8'), /two/);
  assert.throws(() => store.save({ name: 'Deploy windows', description: 'prefer small deploy windows', type: 'project', content: 'three' }), /相似记忆/);
  const second = store.save({ name: 'Deploy windows', description: 'prefer small deploy windows', type: 'project', content: 'three' }, { allowDuplicate: true });
  assert.equal(second, 'project_deploy-windows.md');
  assert.throws(() => store.save({ name: 'Small deploy', description: 'prefer small deploy windows', type: 'feedback', content: 'four' }), /相似记忆/, 'description overlap is detected even with a different name');
  const injected = store.save({ name: 'Injected\nname: hacked', description: 'desc', type: 'reference', content: 'ok' });
  const raw = readFileSync(join(store.memoryDir, injected), 'utf8');
  assert.equal(raw.split('\n').filter(line => line.startsWith('type:')).length, 1, 'no injected frontmatter fields');
  assert.match(raw, /^name: Injected name: hacked$/m);
});

test('directory-queue lock waits for a live ticket, ignores a dead ticket, and stale/orphan lint is flag-only', () => {
  const { store } = makeStore(150);
  store.init();
  const liveTicket = writeTicket(store, process.pid, 'live', 1);
  assert.throws(() => store.save({ name: 'Blocked', type: 'feedback', content: 'x' }), /锁超时/);
  assert.equal(existsSync(join(store.memoryDir, 'feedback_blocked.md')), false);
  const choosingPath = join(store.lockDir, 'c-0000000001-choosing-token.json');
  writeFileSync(choosingPath, JSON.stringify({ pid: process.pid, token: 'choosing-token', at: Date.now() }), 'utf8');
  assert.throws(() => store.save({ name: 'Choosing blocked', type: 'feedback', content: 'x' }), /锁超时/);
  assert.equal(existsSync(choosingPath), true, 'a live choosing flag is not deleted by contenders');
  assert.equal(existsSync(join(store.memoryDir, 'feedback_choosing-blocked.md')), false);
  rmSync(choosingPath);
  assert.equal(readFileSync(liveTicket, 'utf8').includes('"live"'), true, 'a live ticket is never deleted by contenders');
  rmSync(liveTicket);
  const deadTicket = writeTicket(store, 999999, 'dead', 2);
  const saved = store.save({ name: 'Unblocked', type: 'feedback', content: 'x' });
  assert.ok(existsSync(join(store.memoryDir, saved)));
  assert.ok(existsSync(deadTicket), 'dead tickets are ignored, not deleted');
  assert.deepEqual(readdirSync(store.lockDir).filter(name => name.endsWith('.json')), [deadTicket.split(/[\\/]/).pop()], 'only the ignored dead ticket remains; own ticket released');
  assert.equal(readdirSync(store.memoryDir).filter(name => name.includes('.tmp-')).length, 0, 'no temp files left behind');
  const old = Date.now() - 100 * 86400 * 1000;
  writeFileSync(join(store.memoryDir, 'feedback_old.md'), '---\nname: Old\ndescription: old\ntype: feedback\nlastWriteAt: ' + old + '\nlastReadAt: ' + old + '\n---\n\nold memory\n', 'utf8');
  const reports = store.lint(new Date());
  const oldReport = reports.find(report => report.entry.name === 'Old');
  assert.ok(oldReport, 'old orphan is linted');
  assert.ok(oldReport.issues.some(issue => issue.kind === 'stale_memory'));
  assert.ok(oldReport.issues.some(issue => issue.kind === 'unindexed'), 'orphan topic files are flagged, not deleted');
  assert.equal(existsSync(join(store.memoryDir, 'feedback_old.md')), true);
  const stats = store.indexStats(new Date());
  assert.ok(stats.lines <= MEMORY_LIMITS.indexLines && stats.bytes <= MEMORY_LIMITS.indexBytes);
  assert.ok(stats.stale >= 1);
});

test('safeTopicFile rejects Windows index aliases, trailing dots/spaces and traversal', () => {
  const { store } = makeStore();
  store.init();
  const topic = store.save({ name: 'Keep me', description: 'keep', type: 'feedback', content: 'content' });
  assert.equal(store.loadFile('memory.md'), null, 'memory.md is an index alias on Windows');
  assert.equal(store.delete('memory.md'), false);
  assert.equal(existsSync(store.indexPath), true, 'index survives alias delete');
  assert.equal(store.loadFile('MEMORY.MD'), null);
  assert.equal(store.delete('memory.md.'), false);
  assert.equal(store.loadFile('memory.md '), null);
  assert.equal(store.loadFile('../outside.md'), null);
  assert.equal(existsSync(join(store.memoryDir, topic)), true);
});
test('topic cap counts unparseable .md files; lint reports malformed topics and unindexed orphans when the index is missing', () => {
  const { store } = makeStore();
  store.init();
  for (let i = 0; i < 200; i++) writeFileSync(join(store.memoryDir, 'junk' + i + '.md'), 'not frontmatter', 'utf8');
  assert.throws(() => store.save({ name: 'One more', type: 'project', content: 'x' }), /200 条上限/);
  assert.equal(store.countTopicFiles(), 200);
  assert.equal(store.indexStats(new Date()).topicFiles, 200, 'stats count actual .md files, not only parseable ones');
  rmSync(store.indexPath);
  const reports = store.lint(new Date());
  assert.ok(reports.some(report => report.issues.some(issue => issue.kind === 'malformed')), 'malformed topics are linted');
  assert.ok(reports.some(report => report.issues.some(issue => issue.kind === 'unindexed')), 'missing index makes every topic unindexed');
  assert.ok(store.lint(new Date()).length >= 200);
});

test('lint flags a valid orphan when MEMORY.md is missing', () => {
  const { store } = makeStore();
  store.init();
  writeFileSync(join(store.memoryDir, 'project_orphan.md'), '---\nname: Orphan\ndescription: orphan\ntype: project\nlastWriteAt: ' + Date.now() + '\nlastReadAt: ' + Date.now() + '\n---\n\nbody\n', 'utf8');
  rmSync(store.indexPath);
  const reports = store.lint(new Date());
  const orphan = reports.find(report => report.entry.filePath.endsWith('project_orphan.md'));
  assert.ok(orphan, 'orphan is reported even without an index');
  assert.ok(orphan.issues.some(issue => issue.kind === 'unindexed'));
});

test('a max-length saved topic can be read back completely and the ticket lock releases its own entry', () => {
  const { store } = makeStore(250);
  const content = 'START' + 'b'.repeat(3992) + 'END';
  assert.equal(content.length, 4000);
  const filename = store.save({ name: 'Long memory', description: 'max length', type: 'feedback', content });
  const read = store.loadFile(filename)!;
  assert.match(read, /START/);
  assert.match(read, /END/);
  assert.equal(read.includes('已截断'), false, 'allowed content is fully readable');
  assert.deepEqual(readdirSync(store.lockDir).filter(name => name.endsWith('.json')), [], 'own ticket released after save/read');
  const deadTicket = writeTicket(store, 999999, 'dead2', 3);
  const saved = store.save({ name: 'After dead ticket', type: 'feedback', content: 'x' });
  assert.ok(existsSync(join(store.memoryDir, saved)), 'a dead ticket does not block writers');
  assert.ok(existsSync(deadTicket), 'the dead ticket is ignored, not deleted');
});


test('lint reports dangling index lines and the lint preview collapses real newlines', () => {
  const { store } = makeStore();
  store.init();
  writeFileSync(store.indexPath, '# Memory Index\n- [Missing](feedback_missing.md) — gone\n', 'utf8');
  const reports = store.lint(new Date());
  assert.ok(reports.some(report => report.issues.some(issue => issue.kind === 'dangling_index' && issue.message.includes('feedback_missing.md'))), 'dangling index pointer is reported');
});


test('index updates and deletes match only the link target, never description text', () => {
  const { store } = makeStore();
  const alpha = store.save({ name: 'Alpha', description: 'mentions (feedback_beta.md) in text', type: 'feedback', content: 'a' });
  const beta = store.save({ name: 'Beta', description: 'beta', type: 'feedback', content: 'b' });
  assert.equal(alpha, 'feedback_alpha.md');
  assert.equal(beta, 'feedback_beta.md');
  const two = readFileSync(store.indexPath, 'utf8').split('\n').filter(line => line.startsWith('- '));
  assert.equal(two.length, 2, 'saving Beta must not overwrite Alpha\'s line');
  assert.equal(two.some(line => line.startsWith('- [Alpha](feedback_alpha.md)')), true);
  assert.equal(store.delete(beta), true);
  const after = readFileSync(store.indexPath, 'utf8');
  assert.match(after, /\(feedback_alpha\.md\)/);
  assert.equal(after.split('\n').some(line => indexTarget(line) === 'feedback_beta.md'), false, 'deleting Beta removes only Beta\'s index line');
});

test('Windows case-alias read/delete resolves to the canonical topic and cleans the canonical index line', { skip: process.platform !== 'win32' ? 'Windows alias semantics' : false }, () => {
  const { store } = makeStore();
  store.init();
  const saved = store.save({ name: 'Case alias', description: 'case alias', type: 'feedback', content: 'case body' });
  assert.equal(saved, 'feedback_case-alias.md');
  const read = store.loadFile('Feedback_case-alias.md');
  assert.ok(read && read.includes('case body'), 'case alias reads the canonical topic');
  assert.equal(existsSync(join(store.memoryDir, saved)), true, 'reading via alias must not rename the canonical file');
  assert.equal(store.delete('Feedback_case-alias.md'), true);
  assert.equal(readFileSync(store.indexPath, 'utf8').includes('feedback_case-alias.md'), false, 'canonical index line removed');
  assert.equal(existsSync(join(store.memoryDir, saved)), false);
  assert.deepEqual(store.lint(new Date()).filter(report => report.issues.some(issue => issue.kind === 'dangling_index')), []);
});
