import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isMap, parse, parseDocument } from 'yaml';
import type { Frame, FrameRef, PriorityRule, Window } from '../core/types.js';
import { framePath } from '../infrastructure/home.js';
import { autonomyTransitionError, normalizeAutonomy } from '../core/autonomy.js';
import { POLICY_ACTIVE_IDS, effectivePolicyIds } from '../core/policy-gate.js';
import { runtimeActivePolicyIds } from './policy.js';
import { normalizeCapabilityGrants } from '../core/capability-grants.js';
import type { CapabilityGrant } from '../core/types.js';

export class FrameError extends Error {}

/** Non-enumerable source marker; allows live readiness re-reads without changing Frame data/JSON. */
export const FRAME_PATH = Symbol('hozo.framePath');

const FENCE = /```yaml\s*\n([\s\S]*?)```/;

function canonicalValue(value: unknown): unknown {
  if (value === undefined) return { $hozoUndefined: true };
  if (typeof value === 'number' && !Number.isFinite(value)) return { $hozoNumber: String(value) };
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = canonicalValue(item);
    }
    return out;
  }
  return value;
}

/** Stable identity of the effective Frame contract. Includes YAML extension fields, not comments/order. */
export function frameReference(frame: Frame): FrameRef {
  const semantic: Record<string, unknown> = {
    domain: frame.domain, version: frame.version, status: frame.status, phase: frame.phase, asOf: frame.asOf, reviewDue: frame.reviewDue,
    todo: frame.todo, goal: frame.goal, inScope: frame.inScope, outOfScope: frame.outOfScope, never: frame.never,
    notManaged: frame.notManaged, windows: frame.windows, budget: frame.budget, quiet: frame.quiet, allocation: frame.allocation,
    autonomy: frame.autonomy, priorityRules: frame.priorityRules, capabilityGrants: frame.capabilityGrants,
  };
  const source: Record<string, unknown> = { ...(frame.raw ?? {}) };
  for (const [key, value] of Object.entries(semantic)) if (value !== undefined) source[key] = value;
  // Effective policies depend on the live policy library (attached as a non-enumerable view); include
  // the runtime-effective set so a library activation/retirement cannot silently change the contract.
  source.effectivePolicies = [...effectivePolicyIds(frame)].sort();
  const hash = createHash('sha256').update(JSON.stringify(canonicalValue(source))).digest('hex');
  return { domain: frame.domain, version: frame.version, hash };
}

export function sameFrameReference(a?: FrameRef | null, b?: FrameRef | null): boolean {
  return !!a && !!b && a.domain === b.domain && a.version === b.version && a.hash === b.hash;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function windows(value: unknown): Window[] {
  if (!Array.isArray(value)) throw new FrameError('windows must be an array');
  return value.map((v, index) => {
    if (!v || typeof v !== 'object') throw new FrameError('window ' + index + ' must be an object');
    const w = v as Record<string, unknown>;
    if (typeof w.id !== 'string' || !w.id.trim()) throw new FrameError('window ' + index + ' id is required');
    if (typeof w.start !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(w.start)) throw new FrameError('window ' + w.id + ' start must be HH:MM');
    if (typeof w.end !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(w.end)) throw new FrameError('window ' + w.id + ' end must be HH:MM');
    if (w.start >= w.end) throw new FrameError('window ' + w.id + ' start must be before end');
    if (w.depth !== 'deep' && w.depth !== 'medium' && w.depth !== 'glance') throw new FrameError('window ' + w.id + ' depth must be deep, medium or glance');
    if (w.days !== undefined && (!Array.isArray(w.days) || w.days.some(d => typeof d !== 'string'))) throw new FrameError('window ' + w.id + ' days must be strings');
    return { id: w.id, start: w.start, end: w.end, depth: w.depth, days: Array.isArray(w.days) ? w.days as string[] : undefined };
  });
}

function priorityRules(value: unknown): PriorityRule[] {
  if (!Array.isArray(value)) throw new FrameError('priorityRules must be an array');
  return value.map((v, index) => {
    if (!v || typeof v !== 'object') throw new FrameError('priorityRule ' + index + ' must be an object');
    const r = v as Record<string, unknown>;
    if (r.class !== 'decide' && r.class !== 'deadline' && r.class !== 'signal' && r.class !== 'outcome') throw new FrameError('priorityRule ' + index + ' has invalid class');
    if (typeof r.minPriority !== 'number' || !Number.isFinite(r.minPriority) || r.minPriority < 0) throw new FrameError('priorityRule ' + index + ' minPriority must be a finite number >= 0');
    return { class: r.class, minPriority: r.minPriority };
  });
}

export function parseFrameContent(content: string): Frame {
  const match = content.match(FENCE);
  if (!match) throw new FrameError('no yaml block found (expected a fenced yaml block)');
  const data = parse(match[1]) as Record<string, unknown> | null;
  if (!data || typeof data !== 'object') throw new FrameError('yaml block is empty');

  const status = data.status;
  if (status !== 'active' && status !== 'draft') {
    throw new FrameError('status must be draft or active');
  }
  if (status !== 'active') {
    throw new FrameError('frame is not active; fill todo and set status: active');
  }
  const todo = Array.isArray(data.todo) ? data.todo : [];
  if (todo.length > 0) {
    throw new FrameError('frame has ' + todo.length + ' todo item(s); resolve them before activating');
  }
  const never = strings(data.never).filter((s) => s.trim().length > 0);
  if (never.length === 0) throw new FrameError('never must be non-empty');
  const goal = Array.isArray(data.goal) ? data.goal : [];
  if (goal.length === 0) throw new FrameError('goal must be non-empty');
  for (let i = 0; i < goal.length; i++) {
    const g = goal[i];
    if (!g || typeof g !== 'object') throw new FrameError('goal ' + i + ' must be an object');
    const gg = g as Record<string, unknown>;
    if (typeof gg.text !== 'string' || !gg.text.trim()) throw new FrameError('goal ' + i + ' text is required');
    if (typeof gg.doneWhen !== 'string' || !gg.doneWhen.trim()) throw new FrameError('goal ' + i + ' doneWhen is required');
  }
  if (!Array.isArray(data.outOfScope) || data.outOfScope.some(v => typeof v !== 'string')) throw new FrameError('outOfScope must be a string array');
  const outOfScope = strings(data.outOfScope);
  const parsedWindows = windows(data.windows);
  if (parsedWindows.length === 0) throw new FrameError('windows must be non-empty');

  const budgetRaw = data.budget;
  if (!budgetRaw || typeof budgetRaw !== 'object' || Array.isArray(budgetRaw)) throw new FrameError('budget must be an object');
  const budget: Record<string, number> = {};
  for (const key of ['deepPerDay', 'glancePerDay', 'interruptionsPerHour']) {
    const value = (budgetRaw as Record<string, unknown>)[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new FrameError('budget.' + key + ' must be a finite number >= 0');
    budget[key] = value;
  }

  let autonomy: Frame['autonomy'];
  if (data.autonomy !== undefined) {
    autonomy = normalizeAutonomy(data.autonomy);
    if (!autonomy) throw new FrameError('autonomy must be {level:0|1|2|3, evidence?:{samples,regretRate,note}, grantedAt?}');
  }

  let capabilityGrants: CapabilityGrant[] | undefined;
  if (data.capabilityGrants !== undefined) {
    const parsed = normalizeCapabilityGrants(data.capabilityGrants);
    if (!parsed) throw new FrameError('capabilityGrants must be an array of grants {id, grantedBy?, grantedAt?, evidenceRefs?} with unique non-empty ids');
    capabilityGrants = parsed;
  }

  const quietRaw = data.quiet;
  const quiet = Array.isArray(quietRaw)
    ? quietRaw.filter((v): v is { start: string; end: string; days?: string[] } =>
        !!v && typeof v === 'object' && typeof (v as Record<string, unknown>).start === 'string' && typeof (v as Record<string, unknown>).end === 'string')
    : undefined;

  return {
    domain: typeof data.domain === 'string' ? data.domain : 'work',
    version: typeof data.version === 'number' ? data.version : 1,
    status,
    phase: typeof data.phase === 'string' ? data.phase : undefined,
    asOf: typeof data.asOf === 'string' ? data.asOf : undefined,
    reviewDue: typeof data.reviewDue === 'string' ? data.reviewDue : undefined,
    todo,
    goal,
    inScope: Array.isArray(data.inScope) ? data.inScope : [],
    outOfScope,
    never,
    notManaged: strings(data.notManaged),
    windows: parsedWindows,
    budget,
    quiet,
    autonomy,
    allocation: data.allocation && typeof data.allocation === 'object'
      ? {
          reserve: (data.allocation as Record<string, unknown>).reserve && typeof (data.allocation as Record<string, unknown>).reserve === 'object'
            ? Object.fromEntries(Object.entries((data.allocation as Record<string, unknown>).reserve as Record<string, unknown>).filter(([, v]) => typeof v === 'number')) as Record<string, number>
            : undefined,
          borrow: (data.allocation as Record<string, unknown>).borrow === true,
        }
      : undefined,
    priorityRules: priorityRules(data.priorityRules),
    capabilityGrants,
    raw: data,
  };
}

export interface FrameEdit {
  goal?: string;
  doneWhen?: string;
  never?: string[];
  outOfScope?: string[];
  windows?: Window[];
  budget?: Record<string, number>;
  priorityRules?: PriorityRule[];
  quiet?: Frame['quiet'];
  allocation?: Frame['allocation'];
  autonomy?: Frame['autonomy'];
  policies?: string[];
  capabilityGrants?: CapabilityGrant[];
}

export function updateFrameContent(content: string, edit: FrameEdit): string {
  const match = content.match(FENCE);
  if (!match) throw new FrameError('no yaml block found (expected a fenced yaml block)');
  const doc = parseDocument(match[1]);
  if (doc.errors.length > 0) throw new FrameError('frame yaml is invalid: ' + doc.errors[0].message);
  if (edit.goal !== undefined || edit.doneWhen !== undefined) {
    const first = doc.getIn(['goal', 0]);
    if (isMap(first)) {
      if (edit.goal !== undefined) doc.setIn(['goal', 0, 'text'], edit.goal);
      if (edit.doneWhen !== undefined) doc.setIn(['goal', 0, 'doneWhen'], edit.doneWhen);
    } else {
      doc.set('goal', [{ id: 'g1', text: edit.goal ?? '', doneWhen: edit.doneWhen ?? '' }]);
    }
  }
  if (edit.never !== undefined) doc.set('never', edit.never);
  if (edit.outOfScope !== undefined) doc.set('outOfScope', edit.outOfScope);
  if (edit.windows !== undefined) doc.set('windows', edit.windows);
  if (edit.budget !== undefined) doc.set('budget', edit.budget);
  if (edit.priorityRules !== undefined) doc.set('priorityRules', edit.priorityRules);
  if (edit.quiet !== undefined) doc.set('quiet', edit.quiet);
  if (edit.allocation !== undefined) doc.set('allocation', edit.allocation);
  if (edit.policies !== undefined) doc.set('policies', [...edit.policies]);
  if (edit.capabilityGrants !== undefined) {
    const next = normalizeCapabilityGrants(edit.capabilityGrants);
    if (!next) throw new FrameError('capabilityGrants must be an array of grants {id, grantedBy?, grantedAt?, evidenceRefs?} with unique non-empty ids');
    doc.set('capabilityGrants', next);
  }
  if (edit.autonomy !== undefined) {
    const next = normalizeAutonomy(edit.autonomy);
    if (!next) throw new FrameError('autonomy must be {level:0|1|2|3, evidence?:{samples,regretRate,note}, grantedAt?}');
    const problem = autonomyTransitionError(parseFrameContent(content).autonomy, next);
    if (problem) throw new FrameError(problem);
    doc.set('autonomy', next);
  }
  doc.set('version', (Number(doc.get('version')) || 1) + 1);
  const updated = content.replace(FENCE, () => '```yaml\n' + doc.toString() + '```');
  parseFrameContent(updated);
  return updated;
}

/** Change only the runtime policy confirmation list (policy lifecycle maintenance, not a Frame semantic revision). */
export function updateFramePoliciesContent(content: string, policies: string[]): string {
  const match = content.match(FENCE);
  if (!match) throw new FrameError('no yaml block found (expected a fenced yaml block)');
  const doc = parseDocument(match[1]);
  if (doc.errors.length > 0) throw new FrameError('frame yaml is invalid: ' + doc.errors[0].message);
  doc.set('policies', [...policies]);
  const updated = content.replace(FENCE, () => '```yaml\n' + doc.toString() + '```');
  parseFrameContent(updated);
  return updated;
}

export interface LoadFrameOptions {
  policiesPath?: string;
}

/** Attach the live policy-library active set to a Frame that was parsed outside loadFrame (e.g. API responses). */
export function applyRuntimePolicyView(frame: Frame, policyLibraryPath?: string): Frame {
  const activePolicyIds = runtimeActivePolicyIds(policyLibraryPath);
  if (activePolicyIds !== undefined) Object.defineProperty(frame, POLICY_ACTIVE_IDS, { value: activePolicyIds, enumerable: false });
  return frame;
}

export function loadFrame(path = framePath(), options: LoadFrameOptions = {}): Frame {
  const frame = parseFrameContent(readFileSync(path, 'utf8'));
  Object.defineProperty(frame, FRAME_PATH, { value: path, enumerable: false });
  return applyRuntimePolicyView(frame, options.policiesPath);
}
