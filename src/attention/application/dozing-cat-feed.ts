import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AttentionRequest } from '../core/types.js';

export interface DozingCatFeedRow {
  row?: string;
  status: string;
  value?: string;
  suggestedForm?: string;
  title: string;
  url?: string;
  source?: string;
  sourceLevel?: string;
  signalType?: string;
  dcDomains?: string;
  discoveredAt?: string;
  rejectionReason?: string;
}

export interface DozingCatFeedParse {
  rows: DozingCatFeedRow[];
  warnings: string[];
}

export interface DozingCatFeedPreview {
  file: string;
  totalRows: number;
  pendingRows: number;
  requests: AttentionRequest[];
  warnings: string[];
  readOnly: true;
  sourceGap: string;
}

const COLUMNS: Record<string, keyof DozingCatFeedRow> = {
  '#': 'row',
  '状态': 'status',
  '价值级别': 'value',
  '建议消费形态': 'suggestedForm',
  '标题': 'title',
  'URL': 'url',
  '来源': 'source',
  '来源层级': 'sourceLevel',
  '信号类型': 'signalType',
  'DC相关域': 'dcDomains',
  '发现时间': 'discoveredAt',
  '淘汰理由': 'rejectionReason',
};

function splitRow(line: string): string[] {
  const parts = line.trim().split('|');
  if (parts[0] === '') parts.shift();
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.map(part => part.trim());
}

/** Parse Dozing-cat Inbox/FEED.md read-only. Only table rows after the header are considered. */
export function parseDozingCatFeed(markdown: string): DozingCatFeedParse {
  const lines = markdown.split(/\r?\n/);
  const warnings: string[] = [];
  const headerLine = lines.find(line => {
    if (!line.trim().startsWith('|')) return false;
    const cells = splitRow(line);
    return cells.includes('状态') && cells.includes('标题');
  });
  if (!headerLine) return { rows: [], warnings: ['no FEED table header with 状态/标题 found'] };
  const headerIndex = lines.indexOf(headerLine);
  const headers = splitRow(headerLine);
  const indexes = new Map<keyof DozingCatFeedRow, number>();
  for (const [name, key] of Object.entries(COLUMNS)) {
    const index = headers.indexOf(name);
    if (index >= 0) indexes.set(key, index);
  }
  if (!indexes.has('status') || !indexes.has('title')) return { rows: [], warnings: ['FEED table is missing 状态 or 标题 column'] };
  const rows: DozingCatFeedRow[] = [];
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('|')) {
      if (rows.length > 0 && line !== '') break;
      continue;
    }
    if (/^\|[\s:|-]+\|?$/.test(line)) continue; // markdown separator row
    const cells = splitRow(line);
    if (cells.length <= (indexes.get('title') ?? 0)) { warnings.push('skipped short FEED row ' + (i + 1)); continue; }
    const get = (key: keyof DozingCatFeedRow): string | undefined => {
      const index = indexes.get(key);
      if (index === undefined) return undefined;
      const value = cells[index]?.trim();
      return value ? value : undefined;
    };
    const status = get('status');
    const title = get('title');
    if (!status || !title) { warnings.push('skipped FEED row without status/title ' + (i + 1)); continue; }
    rows.push({
      row: get('row'), status, value: get('value'), suggestedForm: get('suggestedForm'), title, url: get('url'),
      source: get('source'), sourceLevel: get('sourceLevel'), signalType: get('signalType'), dcDomains: get('dcDomains'),
      discoveredAt: get('discoveredAt'), rejectionReason: get('rejectionReason'),
    });
  }
  return { rows, warnings };
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

/** Convert pending FEED rows into non-Agent AttentionRequest candidates. Other statuses are not submitted. */
export function feedRowToAttentionRequest(row: DozingCatFeedRow): AttentionRequest {
  const identity = row.url || (row.title + '#' + (row.row ?? ''));
  const id = 'dozing-cat-feed:' + createHash('sha1').update(identity, 'utf8').digest('hex').slice(0, 12);
  const sourceRef: Record<string, unknown> = {
    feed: 'Inbox/FEED.md', row: row.row, status: row.status, suggestedForm: row.suggestedForm, source: row.source,
    sourceLevel: row.sourceLevel, value: row.value, signalType: row.signalType, dcDomains: row.dcDomains, discoveredAt: row.discoveredAt,
  };
  for (const key of Object.keys(sourceRef)) if (sourceRef[key] === undefined) delete sourceRef[key];
  return {
    id,
    source: 'dozing-cat-feed',
    summary: 'Dozing-cat FEED 待审：' + clip(row.title, 180),
    class: 'decide',
    priority: 1,
    kind: 'decision',
    evidenceRefs: row.url ? [row.url] : undefined,
    sourceRef,
  };
}

/** Read-only file-source preview. Current FEED has no live pending item; no source adapter/return path is claimed. */
export function previewDozingCatFeed(file: string): DozingCatFeedPreview {
  const parsed = parseDozingCatFeed(readFileSync(file, 'utf8'));
  const pending = parsed.rows.filter(row => row.status === 'pending');
  return {
    file, totalRows: parsed.rows.length, pendingRows: pending.length, requests: pending.map(feedRowToAttentionRequest),
    warnings: parsed.warnings, readOnly: true,
    sourceGap: 'file-source preview only: no live Dozing-cat Feed/Inbox entry is connected, and there is no return path for Hozo decisions to Dozing-cat; pending rows become AttentionRequest candidates and are not auto-ingested.',
  };
}
