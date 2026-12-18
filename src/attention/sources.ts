import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
  fields?: { summary?: string; status?: string; kind?: string };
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
  fields?: { summary?: string; status?: string; kind?: string };
  backfill?: boolean;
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
  };
  saveSources(file, path);
  return file;
}
