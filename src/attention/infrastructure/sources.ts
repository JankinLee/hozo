import { existsSync, lstatSync, readFileSync, realpathSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { parse, stringify } from 'yaml';
import { sourcesPath } from './home.js';

export interface SourceConfig {
  enabled: boolean;
  consentAt: string | null;
  mode: 'read_only';
  paths: string[];
  backfill?: boolean;
  adapter?: 'json_array' | 'jsonl';
  key?: string;
  fields?: { summary?: string; status?: string; kind?: string; options?: string };
  /**
   * Explicit local reply channel for a generic source (Source Bridge): append-only JSONL file where
   * an Owner-selected choice is written. The source read paths stay read-only; this is an outbox,
   * not a source writeback or a receipt. Only absolute paths are accepted when used.
   */
  reply?: { path: string };
}

export interface SourcesFile {
  version: number;
  sources: Record<string, SourceConfig>;
}

export interface DetectedSource {
  id: string;
  path: string;
  detected: boolean;
}

export function defaultSources(): SourcesFile {
  return {
    version: 1,
    sources: {
      codex: { enabled: false, consentAt: null, mode: 'read_only', paths: [join(homedir(), '.codex', 'sessions')] },
      claude: { enabled: false, consentAt: null, mode: 'read_only', paths: [join(homedir(), '.claude', 'projects')] },
      dsh: { enabled: false, consentAt: null, mode: 'read_only', paths: [] },
    },
  };
}

export function loadSources(path = sourcesPath()): SourcesFile {
  if (!existsSync(path)) return defaultSources();
  const data = parse(readFileSync(path, 'utf8')) as Partial<SourcesFile> | null;
  const base = defaultSources();
  if (!data || typeof data !== 'object') return base;
  for (const [id, src] of Object.entries(data.sources ?? {})) {
    if (!src || typeof src !== 'object') continue;
    const s = src as Partial<SourceConfig>;
    base.sources[id] = {
      enabled: s.enabled === true,
      consentAt: typeof s.consentAt === 'string' ? s.consentAt : null,
      mode: 'read_only',
      paths: Array.isArray(s.paths) ? s.paths.filter((p): p is string => typeof p === 'string') : (base.sources[id]?.paths ?? []),
      backfill: s.backfill === true,
      adapter: s.adapter === 'json_array' || s.adapter === 'jsonl' ? s.adapter : undefined,
      key: typeof s.key === 'string' ? s.key : undefined,
      fields: s.fields && typeof s.fields === 'object' ? s.fields : undefined,
      reply: s.reply && typeof s.reply === 'object' && typeof s.reply.path === 'string' && s.reply.path.trim()
        ? { path: s.reply.path.trim() }
        : undefined,
    };
  }
  return base;
}

export function saveSources(file: SourcesFile, path = sourcesPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, stringify(file), 'utf8');
}

export function isSourceEnabled(id: string, path = sourcesPath()): boolean {
  try { return loadSources(path).sources[id]?.enabled === true; } catch { return false; }
}

export function detectSources(file = loadSources()): DetectedSource[] {
  return Object.entries(file.sources).map(([id, src]) => ({
    id,
    path: src.paths[0] ?? '',
    detected: src.paths.some(p => existsSync(p)),
  }));
}

export function removeSource(id: string, confirmed: boolean, path = sourcesPath()): SourcesFile {
  const file = loadSources(path);
  if (!file.sources[id]) throw new Error('unknown source: ' + id);
  if (!confirmed) throw new Error('confirmation required; rerun with --yes');
  delete file.sources[id];
  saveSources(file, path);
  return file;
}

function foldPath(value: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? value.toLowerCase() : value;
}

/** Canonical path with existing ancestors resolved; symlinks/case aliases in existing parts are covered. */
function canonicalPath(value: string): string {
  const abs = resolve(value);
  try { return realpathSync.native(abs); } catch {}
  const parent = dirname(abs);
  if (parent === abs) return abs;
  return join(canonicalPath(parent), basename(abs));
}

function samePathIdentity(a: string, b: string): boolean {
  if (foldPath(canonicalPath(a)) === foldPath(canonicalPath(b))) return true;
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    // Hard links have different paths but the same file identity. Some Windows stats report ino 0.
    if (sa.ino !== 0 && sb.ino !== 0) return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {}
  return false;
}

function isExistingDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function isInsideDirectory(child: string, directory: string): boolean {
  const rel = relative(foldPath(canonicalPath(directory)), foldPath(canonicalPath(child)));
  return !!rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

/**
 * Validate one source's explicit reply outbox against every configured source read path and every
 * other reply path. The comparison resolves case/symlinks in existing ancestors and file identity
 * (hard links), rejects a symlink reply target itself, and never returns the path in the message.
 */
export function sourceReplyPathError(sources: SourcesFile, sourceId: string): string | null {
  const src = sources.sources[sourceId];
  const configured = src?.reply?.path?.trim();
  if (!src || !configured) return null;
  if (!isAbsolute(configured)) return 'reply path must be absolute';
  const replyAbs = resolve(configured);
  try {
    const st = lstatSync(replyAbs);
    if (st.isSymbolicLink()) return 'reply path must not be a symbolic link';
    if (!st.isFile()) return 'reply path is not a regular file';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') return 'reply path cannot be inspected';
  }
  for (const [id, other] of Object.entries(sources.sources)) {
    for (const readPath of other.paths ?? []) {
      if (!readPath) continue;
      if (samePathIdentity(replyAbs, readPath)) return 'reply path must differ from every source read path';
      if (isExistingDirectory(readPath) && isInsideDirectory(replyAbs, readPath)) return 'reply path must not be inside a source read directory';
    }
    if (id === sourceId) continue;
    const otherReply = other.reply?.path?.trim();
    if (otherReply && samePathIdentity(replyAbs, otherReply)) return 'reply path must be unique per source';
  }
  return null;
}

/** Validate every configured reply path (used before persisting an added source). */
export function validateSourceReplyPaths(sources: SourcesFile): string | null {
  for (const id of Object.keys(sources.sources)) {
    const problem = sourceReplyPathError(sources, id);
    if (problem) return id + ': ' + problem;
  }
  return null;
}

export function disableSource(id: string, path = sourcesPath()): SourcesFile {
  const file = loadSources(path);
  const src = file.sources[id];
  if (!src) throw new Error('unknown source: ' + id);
  src.enabled = false;
  saveSources(file, path);
  return file;
}

export function enableSource(id: string, confirmed: boolean, path = sourcesPath()): SourcesFile {
  const file = loadSources(path);
  const src = file.sources[id];
  if (!src) throw new Error('unknown source: ' + id);
  if (!confirmed) throw new Error('confirmation required; rerun with --yes');
  src.enabled = true;
  src.consentAt = new Date().toISOString();
  saveSources(file, path);
  return file;
}

export interface AddSourceInput {
  id: string;
  path: string;
  adapter?: 'json_array' | 'jsonl';
  key: string;
  fields?: { summary?: string; status?: string; kind?: string; options?: string };
  backfill?: boolean;
  reply?: { path: string };
}

export function addSource(input: AddSourceInput, path = sourcesPath()): SourcesFile {
  const id = input.id.trim();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error('invalid source id: ' + id);
  const file = loadSources(path);
  if (file.sources[id]) throw new Error('source already exists: ' + id);
  const target = input.path.trim();
  if (!target) throw new Error('path required');
  const adapter = input.adapter ?? 'json_array';
  if (adapter !== 'json_array' && adapter !== 'jsonl') throw new Error('adapter must be json_array or jsonl');
  if (!input.key.trim()) throw new Error('key required');
  file.sources[id] = {
    enabled: true,
    consentAt: new Date().toISOString(),
    mode: 'read_only',
    paths: [target],
    backfill: input.backfill === true,
    adapter,
    key: input.key.trim(),
    fields: input.fields,
    ...(input.reply && input.reply.path.trim() ? { reply: { path: input.reply.path.trim() } } : {}),
  };
  const replyProblem = validateSourceReplyPaths(file);
  if (replyProblem) throw new Error(replyProblem);
  saveSources(file, path);
  return file;
}
