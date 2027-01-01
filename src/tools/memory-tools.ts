import type { MemoryStore, MemoryEntry } from '../memory/store.js';
import { MemoryError } from '../memory/store.js';
import { entryAgeDays, isStaleEntry, memoryTtlDays } from '../memory/validator.js';
import type { ToolDefinition } from './registry.js';

export type MemoryToolOpName = 'save' | 'list' | 'search' | 'read' | 'delete' | 'lint';

export interface MemoryToolOp {
  op: MemoryToolOpName;
  ok: boolean;
  mutating: boolean;
  filename?: string;
  code?: string;
}

export interface MemoryToolOptions {
  /** Maximum successful save/delete operations per tool instance (per Judge/Prepare call). */
  maxMutations?: number;
  /** Structured audit callback (no memory content is passed). */
  onOp?: (op: MemoryToolOp) => void;
  now?: () => Date;
}

function ageText(entry: MemoryEntry, now: Date): string {
  const age = entryAgeDays(entry, now);
  if (age === undefined) return '年龄未知';
  const days = Math.floor(age);
  const base = days <= 0 ? '今天更新' : days + ' 天前更新';
  if (isStaleEntry(entry, now)) return base + '，已超过 ' + memoryTtlDays(entry.type) + ' 天 TTL（可能过期，使用前先验证）';
  return base;
}

function formatEntry(entry: MemoryEntry, now: Date): string {
  return '  [' + entry.type + '] ' + entry.name + ' — ' + entry.description + ' · ' + entry.filePath.split(/[\\/]/).pop() + ' · ' + ageText(entry, now);
}

export function createMemoryTool(memoryStore: MemoryStore, options: MemoryToolOptions = {}): ToolDefinition {
  const maxMutations = options.maxMutations ?? Number.POSITIVE_INFINITY;
  const now = options.now ?? (() => new Date());
  let mutationsUsed = 0;
  const emit = (op: MemoryToolOp): void => { try { options.onOp?.(op); } catch {} };
  return {
    name: 'memory',
    description: '管理跨会话记忆。action: save | list | search | read | delete | lint。read/delete 需要 filename（如 project_xxx.md）；save 同名自动覆盖；save 默认查重（allowDuplicate=true 可另存相似条目）；list/search 会显示年龄与陈旧提示；lint 结果自带内容预览，不需要逐条 read',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['save', 'list', 'search', 'read', 'delete', 'lint'] },
        name: { type: 'string', description: 'save 时的记忆名称' },
        description: { type: 'string', description: 'save 时的一句话描述' },
        type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] },
        content: { type: 'string', description: 'save 时的记忆内容（上限 4000 字符）' },
        query: { type: 'string', description: 'search 时的搜索关键词' },
        filename: { type: 'string', description: 'read/delete 时的文件名，如 project_deploy-process.md' },
        allowDuplicate: { type: 'boolean', description: 'save 时确认另存一条与已有记忆相似的条目；同一主题请用相同 name 覆盖更新' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    isReadOnly: false,
    execute: async (args: any) => {
      switch (args.action) {
        case 'save': {
          if (!args.name || !args.type || !args.content) {
            emit({ op: 'save', ok: false, mutating: true, code: 'invalid_input' });
            return '保存失败：需要 name、type、content';
          }
          try {
            const filename = memoryStore.filenameFor(args.name, args.type);
            const existed = memoryStore.peekFile(filename) !== null;
            if (!existed && args.allowDuplicate !== true) {
              const similar = memoryStore.findSimilar({ name: args.name, description: args.description || args.name, type: args.type }, 3);
              if (similar.length > 0) {
                emit({ op: 'save', ok: false, mutating: true, filename, code: 'duplicate' });
                const list = similar.map(item => '  - [' + item.type + '] ' + item.name + ' (' + item.filePath.split(/[\\/]/).pop() + ') — ' + item.description).join('\n');
                return '未保存：发现相似记忆，请先确认是否同一主题：\n' + list + '\n同一主题请用相同 name/type 覆盖更新（save 同名自动覆盖）；确需另存请设置 allowDuplicate=true；已过时请 delete。';
              }
            }
            if (mutationsUsed >= maxMutations) {
              emit({ op: 'save', ok: false, mutating: true, filename, code: 'budget_exhausted' });
              return '写入预算已用尽：本次 Judge/Prepare 最多 ' + maxMutations + ' 次保存/删除；请把维护留到后续请求，或先复用已有记忆。';
            }
            const saved = memoryStore.save({ name: args.name, description: args.description || args.name, type: args.type, content: args.content }, { allowDuplicate: args.allowDuplicate === true });
            mutationsUsed++;
            emit({ op: 'save', ok: true, mutating: true, filename: saved });
            const entry = memoryStore.peekFile(saved);
            const warnings = memoryStore.lintFile(saved, now());
            const lines = [(existed ? '已更新记忆: ' : '已保存到记忆: ') + saved];
            if (entry) lines.push('年龄: ' + ageText(entry, now()));
            if (warnings.length > 0) lines.push('提示（未阻止保存）: ' + warnings.map(issue => issue.kind + ': ' + issue.message).join('；'));
            return lines.join('\n');
          } catch (error: any) {
            if (error instanceof MemoryError) {
              emit({ op: 'save', ok: false, mutating: true, code: error.code });
              return error.message;
            }
            emit({ op: 'save', ok: false, mutating: true, code: 'error' });
            return '保存失败：' + String(error?.message ?? error);
          }
        }
        case 'list': {
          const entries = memoryStore.list();
          emit({ op: 'list', ok: true, mutating: false });
          if (entries.length === 0) return '当前没有存储任何记忆。';
          const current = now();
          const stats = memoryStore.indexStats(current);
          return '记忆列表（共 ' + entries.length + ' 条；索引 ' + stats.lines + ' 行 / ' + stats.bytes + ' 字节，主题上限 ' + entries.length + '/200）：\n' + entries.map(e => formatEntry(e, current)).join('\n');
        }
        case 'search': {
          const results = memoryStore.search(args.query || '', 5);
          emit({ op: 'search', ok: true, mutating: false });
          if (results.length === 0) return '没有找到与 "' + (args.query || '') + '" 相关的记忆。';
          const current = now();
          return 'BM25 搜索结果（' + results.length + ' 条）：\n' + results.map(h =>
            '  [score=' + h.score.toFixed(2) + '] [' + h.entry.type + '] ' + h.entry.name + ' — ' + h.entry.description + ' · ' + h.entry.filePath.split(/[\\/]/).pop() + ' · ' + ageText(h.entry, current)
          ).join('\n');
        }
        case 'read': {
          const entry = memoryStore.peekFile(args.filename);
          const content = memoryStore.loadFile(args.filename);
          if (content === null) {
            emit({ op: 'read', ok: false, mutating: false, filename: args.filename, code: 'not_found' });
            return '文件不存在: ' + args.filename;
          }
          emit({ op: 'read', ok: true, mutating: false, filename: args.filename });
          if (!entry) return content;
          const current = now();
          const head = '[记忆] [' + entry.type + '] ' + entry.name + ' · ' + ageText(entry, current) + ' · 记忆是线索不是事实，涉及文件/命令/决定前先验证';
          return head + '\n' + content;
        }
        case 'delete': {
          if (mutationsUsed >= maxMutations) {
            emit({ op: 'delete', ok: false, mutating: true, filename: args.filename, code: 'budget_exhausted' });
            return '写入预算已用尽：本次 Judge/Prepare 最多 ' + maxMutations + ' 次保存/删除；请把维护留到后续请求。';
          }
          const deleted = memoryStore.delete(args.filename);
          if (!deleted) {
            emit({ op: 'delete', ok: false, mutating: true, filename: args.filename, code: 'not_found' });
            return '文件不存在: ' + args.filename;
          }
          mutationsUsed++;
          emit({ op: 'delete', ok: true, mutating: true, filename: args.filename });
          return '已删除: ' + args.filename;
        }
        case 'lint': {
          const current = now();
          const reports = memoryStore.lint(current);
          emit({ op: 'lint', ok: true, mutating: false });
          if (reports.length === 0) return '记忆库健康，没有发现问题。';
          const lines = ['记忆库 lint 报告（' + reports.length + ' 条有问题）：', ''];
          for (const r of reports) {
            const fname = r.entry.filePath.split(/[\\/]/).pop();
            const preview = r.entry.content.slice(0, 100).replace(/\n/g, ' ');
            lines.push('📁 ' + fname + '  [' + r.entry.type + '] ' + r.entry.name + ' · ' + ageText(r.entry, current));
            lines.push('   内容预览: ' + preview + (r.entry.content.length > 100 ? '...' : ''));
            for (const issue of r.issues) lines.push('   • ' + issue.kind + ': ' + issue.message);
            lines.push('');
          }
          lines.push('提示: 基于以上报告直接操作即可（delete 删除、save 覆盖更新），不需要逐条 read。');
          return lines.join('\n');
        }
        default:
          emit({ op: 'list', ok: false, mutating: false, code: 'unknown_action' });
          return '未知操作: ' + args.action;
      }
    },
  };
}
