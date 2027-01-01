import fs from 'node:fs';
import path from 'node:path';
import type { MemoryEntry } from './store.js';

export interface ValidationIssue {
  kind: 'stale_path' | 'never_used' | 'duplicate_name' | 'unindexed' | 'stale_memory' | 'malformed' | 'dangling_index';
  message: string;
}

export interface ValidationReport {
  entry: MemoryEntry;
  issues: ValidationIssue[];
}

const PATH_RE = /(?<![\w/])([\w./-]+\.(?:ts|tsx|js|jsx|json|md|mdx|sql|yml|yaml|toml|env|sh|py))/g;

export function extractPaths(content: string): string[] {
  const paths = new Set<string>();
  for (const match of content.matchAll(PATH_RE)) {
    paths.add(match[1]);
  }
  return Array.from(paths);
}

// 不同类型的记忆有不同的"保质期"
export const TTL_BY_TYPE: Record<string, number> = {
  user: 365,       // 用户偏好几乎不过期
  feedback: 90,    // 纠正反馈保留 3 个月
  project: 30,     // 项目决策变化快，1 个月
  reference: 14,   // 外部资源引用需要频繁刷新
};

export function memoryTtlDays(type: string): number {
  return TTL_BY_TYPE[type] ?? 30;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Age since the memory was last written (or read when no write time exists). */
export function entryAgeDays(entry: MemoryEntry, now: Date = new Date()): number | undefined {
  const at = entry.lastWriteAt ?? entry.lastReadAt;
  if (!at || !Number.isFinite(at)) return undefined;
  return Math.max(0, (now.getTime() - at) / DAY_MS);
}

/** Stale means the memory has not been rewritten within its type TTL; it is a hint, not an eviction. */
export function isStaleEntry(entry: MemoryEntry, now: Date = new Date()): boolean {
  const age = entryAgeDays(entry, now);
  if (age === undefined) return false;
  return age > memoryTtlDays(entry.type);
}

export function validateEntry(
  entry: MemoryEntry,
  baseDir = '.',
  now: Date = new Date(),
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  const paths = extractPaths(entry.content);
  for (const p of paths) {
    const abs = path.isAbsolute(p) ? p : path.join(baseDir, p);
    if (!fs.existsSync(abs)) {
      issues.push({
        kind: 'stale_path',
        message: `引用的路径不存在：${p}`,
      });
    }
  }

  if (entry.lastReadAt) {
    const staleDays = memoryTtlDays(entry.type);
    const days = (now.getTime() - entry.lastReadAt) / DAY_MS;
    if (days > staleDays) {
      issues.push({
        kind: 'never_used',
        message: `已 ${Math.floor(days)} 天没被读过，超过 ${entry.type} 类型的 ${staleDays} 天保质期`,
      });
    }
  }

  if (isStaleEntry(entry, now)) {
    const age = entryAgeDays(entry, now) ?? 0;
    issues.push({
      kind: 'stale_memory',
      message: `已 ${Math.floor(age)} 天未更新，超过 ${entry.type} 类型的 ${memoryTtlDays(entry.type)} 天新鲜度；使用前先验证，或更新/删除`,
    });
  }

  return issues;
}

export function lintAll(
  entries: MemoryEntry[],
  baseDir = '.',
  now: Date = new Date(),
  indexedFiles?: Iterable<string>,
): ValidationReport[] {
  const reports: ValidationReport[] = [];
  const indexed = indexedFiles ? new Set(indexedFiles) : null;

  const nameCount = new Map<string, number>();
  for (const e of entries) {
    nameCount.set(e.name, (nameCount.get(e.name) || 0) + 1);
  }

  for (const entry of entries) {
    const issues = validateEntry(entry, baseDir, now);
    if ((nameCount.get(entry.name) || 0) > 1) {
      issues.push({
        kind: 'duplicate_name',
        message: `存在 ${nameCount.get(entry.name)} 条同名记忆，可能需要合并`,
      });
    }
    if (indexed && !indexed.has(path.basename(entry.filePath))) {
      issues.push({
        kind: 'unindexed',
        message: '未出现在 MEMORY.md 索引中（孤儿文件）：不会被索引注入，只能通过 search/read 找到；请补回索引或 delete',
      });
    }
    if (issues.length > 0) reports.push({ entry, issues });
  }

  return reports;
}
