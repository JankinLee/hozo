import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { bm25Search, tokenize, type SearchHit } from './search.js';
import { entryAgeDays, isStaleEntry, lintAll, validateEntry, type ValidationIssue, type ValidationReport } from './validator.js';

export interface MemoryEntry {
  name: string;
  description: string;
  type: 'user' | 'feedback' | 'project' | 'reference';
  content: string;
  filePath: string;
  lastWriteAt?: number;
  lastReadAt?: number;
}

const MEMORY_DIR = '.memory';
const INDEX_FILE = 'MEMORY.md';
const LOCK_DIR = '.memory.lock.d';
const VALID_TYPES = ['user', 'feedback', 'project', 'reference'];

/** Hard limits for the Hozo/Claude-style memory directory. Exported so tools, replay and tests share one source. */
export const MEMORY_LIMITS = {
  /** MEMORY.md byte cap (Claude Code memdir uses 25KB). */
  indexBytes: 25 * 1024,
  /** MEMORY.md line cap, including the header line. */
  indexLines: 200,
  /** Topic content cap, enforced on save (rejected, never silently truncated). */
  contentChars: 4000,
  /** Legacy prompt/index display cap. */
  fileChars: 4000,
  /** Topic read cap: allows a max-length saved content plus frontmatter to be read back completely. */
  topicReadChars: 5120,
  /** Maximum number of topic .md files in the memory directory. */
  topicFiles: 200,
  nameChars: 80,
  descriptionChars: 160,
  slugChars: 80,
  indexLineChars: 240,
  /** Default age at which a topic without a type TTL is considered stale. */
  staleDays: 30,
} as const;

export type MemoryErrorCode = 'invalid_input' | 'limit_exceeded' | 'duplicate' | 'locked';

export class MemoryError extends Error {
  readonly code: MemoryErrorCode;
  constructor(code: MemoryErrorCode, message: string) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
  }
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9一-鿿]+/g, '-').replace(/^-+|-+$/g, '');
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, '.' + path.basename(filePath) + '.tmp-' + process.pid + '-' + randomBytes(6).toString('hex'));
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; }
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best-effort backoff */ }
}

/** Filename in a `- [Title](file.md) — description` index line (link target only; description text never matches). */
function indexEntryFilename(line: string): string | null {
  if (!line.startsWith('- ')) return null;
  const match = /^-\s+\[[^\]]*\]\(([^)]+)\)/.exec(line);
  return match ? match[1] : null;
}

function singleLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface MemoryIndexStats {
  exists: boolean;
  bytes: number;
  lines: number;
  entries: number;
  topicFiles: number;
  stale: number;
}

export interface MemorySaveOptions {
  /** Allow a new topic that looks similar to an existing one (default: reject so the caller merges/updates). */
  allowDuplicate?: boolean;
}

export interface MemorySaveInput {
  name: string;
  description?: string;
  type: MemoryEntry['type'];
  content: string;
}

export class MemoryStore {
  private readonly baseDir: string;
  private readonly memoryDirName: string;
  private readonly lockTimeoutMs: number;

  constructor(baseDir: string = '.', memoryDirName: string = MEMORY_DIR, options: { lockTimeoutMs?: number } = {}) {
    this.baseDir = baseDir;
    this.memoryDirName = memoryDirName;
    this.lockTimeoutMs = Math.max(25, Math.floor(options.lockTimeoutMs ?? 5000));
  }

  get memoryDir(): string {
    return path.join(this.baseDir, this.memoryDirName);
  }

  get indexPath(): string {
    return path.join(this.memoryDir, INDEX_FILE);
  }

  get lockDir(): string {
    return path.join(this.memoryDir, LOCK_DIR);
  }

  /** Read the MEMORY.md index without creating the directory or file (context loading must be side-effect free). */
  readIndexIfExists(): string | null {
    try {
      return fs.existsSync(this.indexPath) ? fs.readFileSync(this.indexPath, 'utf-8') : null;
    } catch {
      return null;
    }
  }

  /** Only flat .md topic files inside the memory directory; reject separators, traversal, index aliases and symlinks. */
  private safeTopicFile(filename: string): string | null {
    if (typeof filename !== 'string' || !filename.endsWith('.md')) return null;
    if (filename !== filename.trim() || /[. ]$/.test(filename)) return null;
    if (filename.includes('/') || filename.includes('\\') || filename.includes('\u0000')) return null;
    if (path.basename(filename) !== filename) return null;
    // Windows paths are case-insensitive; memory.md/MEMORY.MD would alias the index.
    if (filename.toLowerCase() === INDEX_FILE.toLowerCase()) return null;
    const filePath = path.join(this.memoryDir, filename);
    try { if (fs.lstatSync(filePath).isSymbolicLink()) return null; } catch {}
    // Resolve aliases (NTFS 8.3 short names, case variants) to the canonical topic path; reject
    // anything that is not a regular .md file directly inside the memory directory or that
    // resolves to the index. Callers operate on the canonical basename (so index updates match).
    try {
      const realpathSync = (fs.realpathSync as unknown as { native?: (p: string) => string }).native ?? fs.realpathSync;
      const realDir = realpathSync(this.memoryDir);
      const realFile = realpathSync(filePath);
      if (realFile === realDir || !realFile.startsWith(realDir + path.sep)) return null;
      if (path.dirname(realFile) !== realDir) return null;
      if (path.basename(realFile).toLowerCase() === INDEX_FILE.toLowerCase()) return null;
      if (!path.basename(realFile).toLowerCase().endsWith('.md')) return null;
      if (!fs.statSync(realFile).isFile()) return null;
      return realFile;
    } catch {}
    return filePath;
  }

  /**
   * Directory-queue advisory lock (Lamport bakery style) around index/topic read-modify-write.
   * Every writer first publishes a `c-` choosing flag, computes a key above all existing tickets,
   * publishes a unique `t-` ticket, clears its choosing flag, then enters only when no live choosing
   * flag exists and its ticket is the smallest live one. No process ever deletes another process's
   * ticket, so there is no stale-reclaim path that can move or delete a fresh owner's lock (ABA).
   * The choosing flag covers the read-max -> publish window: a writer paused there blocks elections
   * instead of later publishing an older key than an in-flight owner. Dead-PID choosing/tickets (or
   * unparseable records older than 2s) are ignored, not deleted. PID reuse fails closed.
   */
  private withLock<T>(fn: () => T): T {
    fs.mkdirSync(this.lockDir, { recursive: true });
    const token = randomUUID();
    const choosingPath = path.join(this.lockDir, 'c-' + String(process.pid).padStart(10, '0') + '-' + token + '.json');
    let entryPath: string | null = null;
    let entryName: string | null = null;
    let choosing = false;
    try {
      const cfd = fs.openSync(choosingPath, 'wx');
      try { fs.writeSync(cfd, JSON.stringify({ pid: process.pid, token, at: Date.now() })); } finally { fs.closeSync(cfd); }
      choosing = true;
      let maxKey = 0;
      for (const name of fs.readdirSync(this.lockDir)) {
        const match = /^t-(\d{16})-/.exec(name);
        if (match) maxKey = Math.max(maxKey, Number(match[1]));
      }
      // Strictly above every existing ticket so a later contender cannot jump ahead, even if the wall clock moves back.
      const key = Math.max(Date.now(), maxKey + 1);
      entryName = 't-' + String(key).padStart(16, '0') + '-' + String(process.pid).padStart(10, '0') + '-' + token + '.json';
      entryPath = path.join(this.lockDir, entryName);
      const fd = fs.openSync(entryPath, 'wx');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now(), key })); } finally { fs.closeSync(fd); }
      // Clear our choosing flag before electing; only our token can clear it.
      try {
        const mineChoosing = JSON.parse(fs.readFileSync(choosingPath, 'utf-8'));
        if (mineChoosing?.token === token) { fs.unlinkSync(choosingPath); choosing = false; }
      } catch {}
      const started = Date.now();
      for (;;) {
        if (!this.anyLiveChoosing()) {
          const winner = this.lockWinner();
          if (winner === entryName) break;
        }
        if (Date.now() - started > this.lockTimeoutMs) {
          throw new MemoryError('locked', '记忆目录正被其他进程写入（锁超时）：' + this.lockDir);
        }
        sleepSync(8 + Math.floor(Math.random() * 12));
      }
      // Fence: our ticket must still be present and ours before entering.
      try {
        const mine = JSON.parse(fs.readFileSync(entryPath, 'utf-8'));
        if (mine?.token !== token) throw new MemoryError('locked', '记忆目录锁记录已变化，放弃写入：' + entryPath);
      } catch (error) {
        if (error instanceof MemoryError) throw error;
        throw new MemoryError('locked', '记忆目录锁记录丢失，放弃写入：' + entryPath);
      }
      return fn();
    } finally {
      if (choosing) {
        try {
          const mineChoosing = JSON.parse(fs.readFileSync(choosingPath, 'utf-8'));
          if (mineChoosing?.token === token) fs.unlinkSync(choosingPath);
        } catch {}
      }
      if (entryPath) {
        try {
          const mine = JSON.parse(fs.readFileSync(entryPath, 'utf-8'));
          if (mine?.token === token) fs.unlinkSync(entryPath);
        } catch {}
      }
    }
  }

  /** True while any live `c-` choosing flag is present (dead or >2s unparseable flags are ignored). */
  private anyLiveChoosing(): boolean {
    let names: string[];
    try { names = fs.readdirSync(this.lockDir).filter(name => name.startsWith('c-') && name.endsWith('.json')); } catch { return false; }
    const now = Date.now();
    for (const name of names) {
      const filePath = path.join(this.lockDir, name);
      let owner: any = null;
      let mtime = now;
      try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        try { owner = JSON.parse(raw); } catch {}
        try { mtime = fs.statSync(filePath).mtimeMs; } catch {}
      } catch { continue; }
      const pid = Number(owner?.pid);
      const live = Number.isFinite(pid) && pid > 0 ? processAlive(pid) : now - mtime <= 2000;
      if (live) return true;
    }
    return false;
  }
  /** Smallest live ticket name in the lock directory (null when nothing live is present). */
  private lockWinner(): string | null {
    let names: string[];
    try { names = fs.readdirSync(this.lockDir).filter(name => name.startsWith('t-') && name.endsWith('.json')); } catch { return null; }
    const now = Date.now();
    const alive: Array<{ name: string; key: number }> = [];
    for (const name of names) {
      const match = /^t-(\d{16})-/.exec(name);
      const key = match ? Number(match[1]) : 0;
      const filePath = path.join(this.lockDir, name);
      let owner: any = null;
      let mtime = now;
      try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        try { owner = JSON.parse(raw); } catch {}
        try { mtime = fs.statSync(filePath).mtimeMs; } catch {}
      } catch { continue; }
      const pid = Number(owner?.pid);
      const isAlive = Number.isFinite(pid) && pid > 0 ? processAlive(pid) : now - mtime <= 2000;
      if (isAlive) alive.push({ name, key });
    }
    if (alive.length === 0) return null;
    alive.sort((a, b) => a.key - b.key || a.name.localeCompare(b.name));
    return alive[0].name;
  }
  private initUnlocked(): void {
    if (!fs.existsSync(this.memoryDir)) fs.mkdirSync(this.memoryDir, { recursive: true });
    if (!fs.existsSync(this.indexPath)) writeFileAtomic(this.indexPath, '# Memory Index\n');
  }

  init(): void {
    this.withLock(() => this.initUnlocked());
  }

  /** All flat .md topic filenames actually on disk (including unparseable ones). */
  private topicFileNames(): string[] {
    try { return fs.readdirSync(this.memoryDir).filter(f => f.endsWith('.md') && f !== INDEX_FILE); } catch { return []; }
  }

  countTopicFiles(): number {
    return this.topicFileNames().length;
  }

  /** Pure read: list topic entries without creating the directory or index. */
  listIfExists(): MemoryEntry[] {
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.memoryDir).filter(f => f.endsWith('.md') && f !== INDEX_FILE);
    } catch {
      return [];
    }
    const entries: MemoryEntry[] = [];
    for (const file of files) {
      const filePath = path.join(this.memoryDir, file);
      try {
        const parsed = this.parseFrontmatter(fs.readFileSync(filePath, 'utf-8'));
        if (parsed) entries.push({ ...parsed, filePath });
      } catch {}
    }
    return entries;
  }

  list(): MemoryEntry[] {
    if (!fs.existsSync(this.memoryDir) || !fs.existsSync(this.indexPath)) this.init();
    return this.listIfExists();
  }

  private readFrontmatterChunk(filePath: string): string {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buffer = Buffer.alloc(2048);
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytes).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Pure metadata read (frontmatter only, content omitted). Used by stats, dedup and stale hints. */
  listMetaIfExists(): MemoryEntry[] {
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.memoryDir).filter(f => f.endsWith('.md') && f !== INDEX_FILE);
    } catch {
      return [];
    }
    const entries: MemoryEntry[] = [];
    for (const file of files) {
      const filePath = path.join(this.memoryDir, file);
      try {
        const parsed = this.parseFrontmatter(this.readFrontmatterChunk(filePath));
        if (parsed) entries.push({ ...parsed, content: '', filePath });
      } catch {}
    }
    return entries;
  }

  /** Pure index stats used by observability/replay/tools. */
  indexStats(now: Date = new Date(), entries?: MemoryEntry[], rawIndex?: string | null): MemoryIndexStats {
    const raw = rawIndex === undefined ? this.readIndexIfExists() : rawIndex;
    const topicEntries = entries ?? this.listMetaIfExists();
    const lines = raw === null ? 0 : raw.split('\n').filter((line, i, arr) => !(line === '' && i === arr.length - 1)).length;
    return {
      exists: raw !== null,
      bytes: raw === null ? 0 : Buffer.byteLength(raw, 'utf8'),
      lines,
      entries: raw === null ? 0 : this.indexFilenames(raw).length,
      topicFiles: this.countTopicFiles(),
      stale: topicEntries.filter(entry => isStaleEntry(entry, now)).length,
    };
  }

  private indexFilenames(indexText: string): string[] {
    const names: string[] = [];
    for (const line of indexText.split('\n')) {
      const name = indexEntryFilename(line);
      if (name) names.push(name);
    }
    return names;
  }

  /** Normalize a save input; throws MemoryError instead of writing malformed frontmatter. */
  private normalizeEntry(entry: MemorySaveInput): { name: string; description: string; type: MemoryEntry['type']; content: string } {
    if (!entry || typeof entry !== 'object') throw new MemoryError('invalid_input', '保存失败：缺少记忆条目');
    if (!VALID_TYPES.includes(entry.type)) {
      throw new MemoryError('invalid_input', '保存失败：type 必须是 user | feedback | project | reference');
    }
    const name = singleLine(entry.name);
    if (!name) throw new MemoryError('invalid_input', '保存失败：name 不能为空');
    if (name.length > MEMORY_LIMITS.nameChars) throw new MemoryError('invalid_input', '保存失败：name 超过 ' + MEMORY_LIMITS.nameChars + ' 字符上限（当前 ' + name.length + '），请缩短');
    const description = singleLine(entry.description) || name;
    if (description.length > MEMORY_LIMITS.descriptionChars) throw new MemoryError('invalid_input', '保存失败：description 超过 ' + MEMORY_LIMITS.descriptionChars + ' 字符上限（当前 ' + description.length + '），请缩短');
    if (typeof entry.content !== 'string' || !entry.content.trim()) throw new MemoryError('invalid_input', '保存失败：content 不能为空');
    const content = entry.content.replace(/\r\n/g, '\n').replace(/\u0000/g, '');
    if (content.length > MEMORY_LIMITS.contentChars) {
      throw new MemoryError('limit_exceeded', '保存失败：content 超过 ' + MEMORY_LIMITS.contentChars + ' 字符上限（当前 ' + content.length + '）；请拆成多条主题记忆，或删除冗余后再保存。');
    }
    return { name, description, type: entry.type, content };
  }

  /** Deterministic topic filename for a name/type pair. */
  filenameFor(name: string, type: MemoryEntry['type']): string {
    if (!VALID_TYPES.includes(type)) throw new MemoryError('invalid_input', 'type 必须是 user | feedback | project | reference');
    const slug = slugify(singleLine(name)).slice(0, MEMORY_LIMITS.slugChars).replace(/-+$/g, '');
    if (!slug) throw new MemoryError('invalid_input', '保存失败：name 无法生成文件名，请使用包含文字或数字的 name');
    return type + '_' + slug + '.md';
  }

  /** Similar existing memories (same name slug, or high name+description token overlap). Pure read. */
  findSimilar(input: { name: string; description?: string; type?: MemoryEntry['type'] }, limit = 3): MemoryEntry[] {
    return this.findSimilarIn(this.listMetaIfExists(), input, undefined, limit);
  }

  private findSimilarIn(entries: MemoryEntry[], input: { name: string; description?: string; type?: MemoryEntry['type'] }, ownFilename: string | undefined, limit: number): MemoryEntry[] {
    const inputSlug = slugify(singleLine(input.name));
    const inputTokens = new Set(tokenize(singleLine(input.name) + ' ' + singleLine(input.description ?? '')));
    const ownPath = ownFilename ? path.join(this.memoryDir, ownFilename) : undefined;
    const scored: Array<{ entry: MemoryEntry; score: number }> = [];
    for (const entry of entries) {
      if (ownPath && entry.filePath === ownPath) continue;
      const slugEqual = inputSlug.length > 0 && slugify(entry.name) === inputSlug;
      const other = new Set(tokenize(entry.name + ' ' + entry.description));
      let overlap = 0;
      for (const token of inputTokens) if (other.has(token)) overlap++;
      const union = inputTokens.size + other.size - overlap;
      const similarity = union > 0 ? overlap / union : 0;
      if (!slugEqual && !(inputTokens.size >= 2 && similarity >= 0.6)) continue;
      scored.push({ entry, score: (slugEqual ? 10 : 0) + similarity });
    }
    scored.sort((a, b) => b.score - a.score || a.entry.filePath.localeCompare(b.entry.filePath));
    return scored.slice(0, limit).map(item => item.entry);
  }

  save(entry: MemorySaveInput, options: MemorySaveOptions = {}): string {
    const clean = this.normalizeEntry(entry);
    const filename = this.filenameFor(clean.name, clean.type);
    const filePath = path.join(this.memoryDir, filename);
    return this.withLock(() => {
      this.initUnlocked();
      const existed = fs.existsSync(filePath);
      const existingEntries = existed ? [] : this.listMetaIfExists();
      if (!existed && this.countTopicFiles() >= MEMORY_LIMITS.topicFiles) {
        throw new MemoryError('limit_exceeded', '保存失败：主题记忆已达 ' + MEMORY_LIMITS.topicFiles + ' 条上限；请先 delete 或合并旧记忆。');
      }
      if (!existed && options.allowDuplicate !== true) {
        const similar = this.findSimilarIn(existingEntries, clean, filename, 3);
        if (similar.length > 0) {
          const list = similar.map(item => path.basename(item.filePath) + '（' + item.type + '：' + item.name + '）').join('、');
          throw new MemoryError('duplicate', '未保存：发现相似记忆 ' + list + '。同一主题请用相同 name 覆盖更新，或先 delete 旧条目；确需另存请设置 allowDuplicate=true。');
        }
      }
      const now = Date.now();
      const fileContent = [
        '---',
        'name: ' + clean.name,
        'description: ' + clean.description,
        'type: ' + clean.type,
        'lastWriteAt: ' + now,
        'lastReadAt: ' + now,
        '---',
        '',
        clean.content,
      ].join('\n');
      const indexBefore = fs.readFileSync(this.indexPath, 'utf-8');
      const nextIndex = this.renderNextIndex(indexBefore, clean.name, filename, clean.description);
      const previousTopic = existed ? fs.readFileSync(filePath, 'utf-8') : null;
      writeFileAtomic(filePath, fileContent);
      try {
        writeFileAtomic(this.indexPath, nextIndex);
      } catch (error) {
        try {
          if (previousTopic !== null) writeFileAtomic(filePath, previousTopic);
          else fs.unlinkSync(filePath);
        } catch {}
        throw error;
      }
      return filename;
    });
  }

  private renderNextIndex(indexContent: string, name: string, filename: string, description: string): string {
    const lines = indexContent.split('\n');
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const safeName = singleLine(name).replace(/[\[\]()]/g, ' ') || path.basename(filename);
    const safeDescription = singleLine(description);
    let newLine = '- [' + safeName + '](' + filename + ') — ' + safeDescription;
    if (newLine.length > MEMORY_LIMITS.indexLineChars) newLine = newLine.slice(0, MEMORY_LIMITS.indexLineChars - 1) + '…';
    const existingIdx = lines.findIndex(line => indexEntryFilename(line) === filename);
    if (existingIdx >= 0) lines[existingIdx] = newLine;
    else lines.push(newLine);
    const next = lines.join('\n') + '\n';
    const nextLines = lines.length;
    if (nextLines > MEMORY_LIMITS.indexLines) {
      throw new MemoryError('limit_exceeded', '保存失败：MEMORY.md 已达 ' + MEMORY_LIMITS.indexLines + ' 行上限；请先合并或 delete 旧记忆再 save。');
    }
    const bytes = Buffer.byteLength(next, 'utf8');
    if (bytes > MEMORY_LIMITS.indexBytes) {
      throw new MemoryError('limit_exceeded', '保存失败：MEMORY.md 已达 ' + MEMORY_LIMITS.indexBytes + ' 字节（25KB）上限（当前 ' + bytes + '）；请先合并或 delete 旧记忆再 save。');
    }
    return next;
  }

  search(query: string, topK = 5): SearchHit[] {
    return bm25Search(this.list(), query, topK);
  }

  loadIndex(): string {
    if (!fs.existsSync(this.memoryDir) || !fs.existsSync(this.indexPath)) this.init();
    const raw = fs.readFileSync(this.indexPath, 'utf-8');
    return raw.length > MEMORY_LIMITS.fileChars ? raw.slice(0, MEMORY_LIMITS.fileChars) + '\n...(已截断)' : raw;
  }

  loadFile(filename: string): string | null {
    const filePath = this.safeTopicFile(filename);
    if (!filePath || !fs.existsSync(filePath)) return null;
    try { this.withLock(() => this.touchReadAtUnlocked(path.basename(filePath))); } catch {}
    const raw = fs.readFileSync(filePath, 'utf-8');
    return raw.length > MEMORY_LIMITS.topicReadChars ? raw.slice(0, MEMORY_LIMITS.topicReadChars) + '\n...(已截断)' : raw;
  }

  /** Entry metadata without touching lastReadAt. */
  peekFile(filename: string): MemoryEntry | null {
    const filePath = this.safeTopicFile(filename);
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
      const parsed = this.parseFrontmatter(fs.readFileSync(filePath, 'utf-8'));
      return parsed ? { ...parsed, filePath } : null;
    } catch {
      return null;
    }
  }

  private touchReadAtUnlocked(filename: string): void {
    const filePath = path.join(this.memoryDir, filename);
    const raw = fs.readFileSync(filePath, 'utf-8');
    const now = Date.now();
    let updated: string;
    if (/^lastReadAt:.*$/m.test(raw)) {
      updated = raw.replace(/^lastReadAt:.*$/m, 'lastReadAt: ' + now);
    } else {
      updated = raw.replace(/^---\n/, '---\nlastReadAt: ' + now + '\n');
    }
    if (updated !== raw) writeFileAtomic(filePath, updated);
  }

  delete(filename: string): boolean {
    const filePath = this.safeTopicFile(filename);
    if (!filePath) return false;
    return this.withLock(() => {
      if (!fs.existsSync(filePath)) return false;
      const previousTopic = fs.readFileSync(filePath, 'utf-8');
      let indexBefore: string | null = null;
      try {
        if (fs.existsSync(this.indexPath)) {
          indexBefore = fs.readFileSync(this.indexPath, 'utf-8');
          const canonical = path.basename(filePath);
          const names = [canonical, filename].filter((name, index, all) => name && all.indexOf(name) === index);
          const lines = indexBefore.split('\n').filter(line => !names.some(name => indexEntryFilename(line) === name));
          writeFileAtomic(this.indexPath, lines.join('\n'));
        }
        fs.unlinkSync(filePath);
      } catch (error) {
        try { if (!fs.existsSync(filePath)) writeFileAtomic(filePath, previousTopic); } catch {}
        try {
          if (indexBefore !== null && fs.existsSync(this.indexPath)) {
            const current = fs.readFileSync(this.indexPath, 'utf-8');
            if (current !== indexBefore) writeFileAtomic(this.indexPath, indexBefore);
          }
        } catch {}
        throw error;
      }
      return true;
    });
  }

  lint(now: Date = new Date(), entries?: MemoryEntry[], rawIndex?: string | null): ValidationReport[] {
    const list = entries ?? this.listIfExists();
    const files = this.topicFileNames();
    const index = rawIndex === undefined ? this.readIndexIfExists() : rawIndex;
    // A missing index means every topic is unindexed (not "nothing to check").
    const indexed = index === null ? [] : this.indexFilenames(index);
    const reports = lintAll(list, this.baseDir, now, indexed);
    const known = new Set(list.map(entry => path.basename(entry.filePath)));
    for (const file of files) {
      if (known.has(file)) continue;
      const issues: ValidationIssue[] = [{ kind: 'malformed', message: '无法解析 frontmatter：主题文件需要 name/description/type（user|feedback|project|reference）' }];
      if (!indexed.includes(file)) issues.push({ kind: 'unindexed', message: '未出现在 MEMORY.md 索引中（孤儿文件）' });
      reports.push({
        entry: { name: file, description: '', type: 'reference', content: '', filePath: path.join(this.memoryDir, file) },
        issues,
      });
    }
    const onDisk = new Set(files);
    const dangling = new Set<string>();
    for (const name of indexed) {
      if (onDisk.has(name) || dangling.has(name)) continue;
      dangling.add(name);
      reports.push({
        entry: { name: INDEX_FILE, description: '', type: 'reference', content: '', filePath: this.indexPath },
        issues: [{ kind: 'dangling_index', message: '索引指向不存在的主题文件：' + name }],
      });
    }
    return reports;
  }

  /** Lint one topic file after a save; returns [] when it is unknown. */
  lintFile(filename: string, now: Date = new Date()): ValidationIssue[] {
    const entry = this.peekFile(filename);
    if (!entry) return [];
    return validateEntry(entry, this.baseDir, now);
  }

  entryFor(filename: string): MemoryEntry | null {
    return this.peekFile(filename);
  }

  ageDays(entry: MemoryEntry, now: Date = new Date()): number | undefined {
    return entryAgeDays(entry, now);
  }

  buildPromptSection(): string {
    this.init();
    const index = this.loadIndex();
    const entries = this.list();

    if (entries.length === 0) {
      return '[记忆系统] 当前没有存储任何记忆。你可以使用 memory 工具来保存重要信息。';
    }

    const lines = [
      `[记忆系统] 共 ${entries.length} 条记忆`,
      '',
      '记忆索引：',
      index,
      '',
      '使用 memory 工具的 read 操作来读取具体记忆内容；用 search 做 BM25 搜索；用 lint 检查记忆库健康度。',
      '',
      '记忆使用原则：',
      '- 记忆是线索，不是事实——使用前先用工具验证（read_file、grep 确认路径和内容是否还存在）',
      '- 不存代码能推导的（技术栈、目录结构）、git 能查的（谁改了什么）、文档已经写了的',
      '- 只存对话中出现的、其他地方推导不出来的信息（用户偏好、纠正反馈、项目决策、外部资源）',
    ];
    return lines.join('\n');
  }

  private parseFrontmatter(raw: string): Omit<MemoryEntry, 'filePath'> | null {
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (!match) return null;

    const meta: Record<string, string> = {};
    for (const line of match[1].split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx > 0) {
        meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }

    if (!meta.name || !meta.type || !VALID_TYPES.includes(meta.type)) return null;

    return {
      name: meta.name,
      description: meta.description || '',
      type: meta.type as MemoryEntry['type'],
      content: match[2].trim(),
      lastWriteAt: meta.lastWriteAt ? Number(meta.lastWriteAt) : undefined,
      lastReadAt: meta.lastReadAt ? Number(meta.lastReadAt) : undefined,
    };
  }
}
