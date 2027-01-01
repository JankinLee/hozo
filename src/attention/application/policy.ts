import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parse } from 'yaml';
import type { Allocation, AttentionRequest, Frame, LedgerEvent } from '../core/types.js';
import { policiesPath } from '../infrastructure/home.js';
import { confirmedPolicyIds, effectivePolicyIds, IMPLEMENTED_POLICY_IDS } from '../core/policy-gate.js';
import { isNoAttention } from '../core/allocation-semantics.js';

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
  retiredAt?: string;
  retiredBy?: string;
  retiredReason?: string;
  supersededBy?: string;
  lastReviewedAt?: string;
  reviewedBy?: string;
  reviewCount?: number;
  lastReviewHits?: number | null;
  lastReviewLastHit?: string | null;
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

let runtimeActiveCache: { path: string; mtimeMs: number; ctimeMs: number; mode: number; size: number; ids: Set<string> } | undefined;

/** Drop the cached active-library view (called after this process writes the policy library). */
export function invalidateRuntimePolicyCache(): void {
  runtimeActiveCache = undefined;
}

/** Active+implemented policy ids from the current library, cached by file mtime/size. An unreadable/missing
 *  library returns undefined so direct/test Frame objects keep the implemented-only behavior; a readable but
 *  inactive library returns an empty set (all policies off). */
export function runtimeActivePolicyIds(path = process.env.HOZO_POLICIES ?? policiesPath()): Set<string> | undefined {
  try {
    const stat = statSync(path);
    if (!runtimeActiveCache || runtimeActiveCache.path !== path || runtimeActiveCache.mtimeMs !== stat.mtimeMs || runtimeActiveCache.ctimeMs !== stat.ctimeMs || runtimeActiveCache.mode !== stat.mode || runtimeActiveCache.size !== stat.size) {
      const lib = loadPolicies(path);
      const ids = lib.status === 'active'
        ? new Set(lib.policies.filter(p => p.status === 'active' && IMPLEMENTED_POLICY_IDS.has(p.id)).map(p => p.id))
        : new Set<string>();
      runtimeActiveCache = { path, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, mode: stat.mode, size: stat.size, ids };
    }
    return new Set(runtimeActiveCache.ids);
  } catch (error: any) {
    // Unreadable but present library => fail closed (no policy grant); a missing library keeps legacy/direct
    // Frame behavior so tests and profiles without a policy catalog are not accidentally given new meaning.
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : new Set();
  }
}

export function inferPolicyRef(request: AttentionRequest, allocation: Allocation, frame: Frame): string | undefined {
  const enabled = effectivePolicyIds(frame);
  const pick = (id: string): string | undefined => (enabled.has(id) ? id : undefined);

  // only real no-attention results with an authorized self_heal/low_risk_decide execution are policy hits;
  // active accept+absorbed and legacy absorb records both route through the same decision.
  if (isNoAttention(allocation)) {
    // Legacy absorb records may lack an autonomy audit; keep inferPolicyRef compatible for replay.
    if (allocation.disposition === 'absorb') return pick('P-ATTN-02');
    if (allocation.autonomy?.allowed === true
      && (allocation.autonomy?.capability === 'self_heal' || allocation.autonomy?.capability === 'low_risk_decide')) return pick('P-ATTN-02');
  }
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

export type PolicyIssueKind = 'unimplemented' | 'library_inactive_confirmed' | 'not_in_library' | 'review_due';

export interface PolicyIssue {
  policyId: string;
  kind: PolicyIssueKind;
  detail: string;
  confirmed: boolean;
  implemented: boolean;
}

export interface PolicyHealth {
  effective: string[];
  confirmed: string[];
  issues: PolicyIssue[];
}

/**
 * Read-only policy integrity audit. Effective for display = Frame-confirmed AND library-active AND
 * implemented in code. A_attn policy maintenance reconciles the Frame confirmation list to the
 * active implemented library and acts on due reviews; health itself never writes files.
 */
export function policyHealth(
  lib: PolicyLibrary,
  frame: Frame | null | undefined,
  stats: Record<string, PolicyHitStat>,
  now: Date = new Date()
): PolicyHealth {
  const confirmed = confirmedPolicyIds(frame);
  const issues: PolicyIssue[] = [];
  const byId = new Map(lib.policies.map(p => [p.id, p]));
  const activeImplemented = lib.status === 'active'
    ? new Set(lib.policies.filter(p => p.status === 'active' && IMPLEMENTED_POLICY_IDS.has(p.id)).map(p => p.id))
    : new Set<string>();
  const effective = [...effectivePolicyIds(frame)].filter(id => activeImplemented.has(id)).sort();
  for (const p of lib.policies) {
    const isConfirmed = confirmed.has(p.id);
    const implemented = IMPLEMENTED_POLICY_IDS.has(p.id);
    if (p.status === 'active' && !implemented) {
      issues.push({
        policyId: p.id,
        kind: 'unimplemented',
        detail: 'no runtime consumer; Frame confirmation cannot make this policy effective',
        confirmed: isConfirmed,
        implemented,
      });
    }
    if (p.status !== 'active' && isConfirmed) {
      issues.push({
        policyId: p.id,
        kind: 'library_inactive_confirmed',
        detail: 'Frame lists a policy whose library status is ' + p.status + '; reconcile policy status or Frame confirmation',
        confirmed: isConfirmed,
        implemented,
      });
    }
    if (p.status === 'active' && p.reviewAt) {
      const due = Date.parse(p.reviewAt);
      if (Number.isFinite(due) && due <= now.getTime()) {
        issues.push({
          policyId: p.id,
          kind: 'review_due',
          detail: 'reviewAt ' + p.reviewAt + ' is due; review hits=' + (stats[p.id]?.hits ?? 0) + ' lastHit=' + (stats[p.id]?.lastHit ?? '-') + (p.retireIf ? ' retireIf: ' + p.retireIf : ''),
          confirmed: isConfirmed,
          implemented,
        });
      }
    }
  }
  for (const id of confirmed) {
    if (!byId.has(id)) {
      issues.push({
        policyId: id,
        kind: 'not_in_library',
        detail: 'Frame confirms a policy id that is absent from the policy library',
        confirmed: true,
        implemented: IMPLEMENTED_POLICY_IDS.has(id),
      });
    }
  }
  return { effective, confirmed: [...confirmed].sort(), issues };
}

/** The policy ids the first-run Frame confirms by default. */
export const DEFAULT_POLICY_IDS: readonly string[] = ['P-ATTN-02', 'P-ATTN-04'];

/** Built-in copy of the default policy library for a clean profile (no repo data needed). */
export const DEFAULT_POLICY_LIBRARY_YAML = [
  'version: 1',
  'asOf: 2026-12-30',
  'status: active',
  'owner: human',
  '',
  'library:',
  '  review: weekly',
  '  staleAfterDays: 30',
  '  maintenance: autonomous',
  '  maintainedBy: a_attn',
  '  semanticChangeRequires: owner-for-behavior-or-boundary-change',
  '  note: "库由 A_attn 自主维护：记录命中、发现漂移/过期、退役无消费者声明、按周期复审并清理失效确认，动作留痕且可回退。改变处置语义/边界/权限的策略变更新增或变更仍由 owner 确认；生命周期维护不请求 owner。"',
  '',
  'policies:',
  '  - id: P-ATTN-02',
  '    kind: policy',
  '    scope: intake',
  '    rule: "outOfScope 或低风险 outcome -> accept 但不投放（无需关注），不单独投放。"',
  '    prevents: "状态刷屏"',
  '    status: active',
  '    reviewAt: 2026-12-31',
  '    retireIf: "30d 0 命中，或 digest 已覆盖"',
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
  '    rule: "策略库的生命周期（记录、复审、退役无消费者声明、清理失效确认）由 A_attn 自主维护并留痕；新增或改变影响处置/边界/权限的策略语义需 owner 确认。"',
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
