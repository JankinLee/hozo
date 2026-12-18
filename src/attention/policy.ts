import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parse } from 'yaml';
import type { Allocation, AttentionRequest, Frame, LedgerEvent } from './core/types.js';
import { policiesPath } from './home.js';
import { confirmedPolicyIds } from './core/policy-gate.js';

export interface PolicyEntry {
  id: string;
  kind?: string;
  scope?: string;
  rule: string;
  prevents?: string;
  status: string;
  reviewAt?: string;
  retireIf?: string;
  rationaleRefs?: string[];
  hitCount?: number;
  lastHit?: string | null;
}

export interface PolicyLibrary {
  version: number;
  asOf: string;
  status: string;
  policies: PolicyEntry[];
  invariants: PolicyEntry[];
  constitutional: PolicyEntry[];
}

function entries(value: unknown): PolicyEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is PolicyEntry => {
    if (!v || typeof v !== 'object') return false;
    const p = v as Record<string, unknown>;
    return typeof p.id === 'string' && typeof p.rule === 'string';
  });
}

export function loadPolicies(path = policiesPath()): PolicyLibrary {
  const data = parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
  if (!data || typeof data !== 'object') throw new Error('policy library is empty');
  return {
    version: typeof data.version === 'number' ? data.version : 1,
    asOf: typeof data.asOf === 'string' ? data.asOf : '',
    status: typeof data.status === 'string' ? data.status : 'draft',
    policies: entries(data.policies),
    invariants: entries(data.invariants),
    constitutional: entries(data.constitutional),
  };
}

export function inferPolicyRef(request: AttentionRequest, allocation: Allocation, frame: Frame): string | undefined {
  const enabled = confirmedPolicyIds(frame);
  const pick = (id: string): string | undefined => (enabled.has(id) ? id : undefined);

  // never -> reject is a human boundary, not an A_attn policy execution; it is not a policy hit.
  if (allocation.disposition === 'absorb') return pick('P-ATTN-02');
  if (allocation.execution === 'delegate') return pick('P-ATTN-03');
  if (allocation.disposition === 'return') return pick('P-ATTN-06');
  return undefined;
}

export interface PolicyHitStat { hits: number; lastHit?: string }

/** hitCount / lastHit are derived from the append-only ledger, never trusted from stale YAML copies. */
export function policyHitStats(events: LedgerEvent[]): Record<string, PolicyHitStat> {
  const out: Record<string, PolicyHitStat> = {};
  const lastMs = new Map<string, number>();
  for (const e of events) {
    if (e.kind !== 'policy_hit') continue;
    const cur = out[e.policyId] ?? { hits: 0 };
    cur.hits += 1;
    const ms = Date.parse(e.at);
    if (Number.isFinite(ms) && (lastMs.get(e.policyId) === undefined || ms >= lastMs.get(e.policyId)!)) {
      cur.lastHit = e.at;
      lastMs.set(e.policyId, ms);
    }
    out[e.policyId] = cur;
  }
  return out;
}

/** The policy ids the first-run Frame confirms by default. */
export const DEFAULT_POLICY_IDS: readonly string[] = ['P-ATTN-01', 'P-ATTN-02', 'P-ATTN-03', 'P-ATTN-04', 'P-ATTN-06'];

/** Built-in copy of the default policy library for a clean profile (no repo data needed). */
export const DEFAULT_POLICY_LIBRARY_YAML = [
  'version: 1',
  'asOf: 2026-12-17',
  'status: active',
  'owner: human',
  '',
  'library:',
  '  review: weekly',
  '  staleAfterDays: 30',
  '  semanticChangeRequires: human-confirm',
  '  note: "库由 A_attn 持续维护：记命中、发现冲突/过期、提议修订；语义变更需人确认。执行面确定，维护面判断。"',
  '',
  'policies:',
  '  - id: P-ATTN-01',
  '    kind: policy',
  '    scope: intake',
  '    rule: "summary 命中 frame.never -> reject + self_heal，不投放。"',
  '    prevents: "低价值中断"',
  '    status: active',
  '    reviewAt: 2026-12-31',
  '    retireIf: "30d 0 命中，或被 frame.never 取代"',
  '    rationaleRefs: ["dec-self-0006-reposition-to-attention-demand-side"]',
  '',
  '  - id: P-ATTN-02',
  '    kind: policy',
  '    scope: intake',
  '    rule: "outOfScope 或 outcome -> absorb + digest，不单独投放。"',
  '    prevents: "状态刷屏"',
  '    status: active',
  '    reviewAt: 2026-12-31',
  '    retireIf: "30d 0 命中，或 digest 已覆盖"',
  '    rationaleRefs: []',
  '',
  '  - id: P-ATTN-03',
  '    kind: policy',
  '    scope: execution',
  '    rule: "任务型 -> 默认委派；只有自执与委派都不可行才写人工，并写原因。"',
  '    prevents: "任务逃避"',
  '    status: active',
  '    reviewAt: 2026-12-31',
  '    retireIf: "委派实现后，人工率仍 > 20%"',
  '    rationaleRefs: []',
  '',
  '  - id: P-ATTN-04',
  '    kind: policy',
  '    scope: merge',
  '    rule: "同 source + 归一化 summary，24h 内合并；必须留 mergedFrom。"',
  '    prevents: "重复占用"',
  '    status: active',
  '    reviewAt: 2026-12-31',
  '    retireIf: "合并后重复率未下降"',
  '    rationaleRefs: []',
  '',
  '  - id: P-ATTN-06',
  '    kind: policy',
  '    scope: sufficiency',
  '    rule: "决策请求缺少 grounds -> return，不投放。"',
  '    prevents: "决策逃避 / 分析逃避"',
  '    status: active',
  '    reviewAt: 2026-12-31',
  '    retireIf: "return 后补足率 < 50%"',
  '    rationaleRefs: []',
  '',
  'invariants:',
  '  - id: I-SAFE-01',
  '    rule: "不可逆永不 self_heal；必须 accept + now。"',
  '    note: "安全不变量，不可配置"',
  '  - id: I-AUDIT-01',
  '    rule: "每次处置写 ledger；不允许静默丢弃。"',
  '    note: "审计不变量，不可配置"',
  '',
  'constitutional:',
  '  - id: C-GOV-01',
  '    rule: "新策略（语义变更）需人确认；既有策略的应用可自决。"',
  '  - id: C-GOV-02',
  '    rule: "不改 notManaged；不替外部 agent 做长期可靠性评定。"',
  '',
].join('\n');

/** Create the default policy library when the user-data copy is missing. Never overwrites an existing library. */
export function ensurePolicyLibrary(path = policiesPath()): { created: boolean; path: string } {
  if (existsSync(path)) return { created: false, path };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, DEFAULT_POLICY_LIBRARY_YAML, 'utf8');
  return { created: true, path };
}
