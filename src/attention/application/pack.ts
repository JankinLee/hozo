import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { Frame, PackSummary } from '../core/types.js';

export interface GoalResource {
  repo?: string;
  paths?: string[];
  decisions?: string[];
}

export interface Goal {
  id: string;
  text?: string;
  weight?: number;
  doneWhen?: string;
  resources?: GoalResource;
}

export interface Pack {
  goalId: string;
  asOf: string;
  state: string;
  changedSince: string[];
  refs: string[];
  openQuestions: string[];
  budget: number;
}

export interface PackStrategy {
  name: string;
  render(pack: Pack, budget?: number): string;
}

export function validatePack(pack: Partial<Pack>): string[] {
  const missing: string[] = [];
  if (typeof pack.goalId !== 'string' || pack.goalId.length === 0) missing.push('goalId');
  if (typeof pack.asOf !== 'string' || pack.asOf.length === 0) missing.push('asOf');
  if (typeof pack.state !== 'string' || pack.state.length === 0) missing.push('state');
  if (!Array.isArray(pack.changedSince)) missing.push('changedSince');
  if (!Array.isArray(pack.refs)) missing.push('refs');
  if (!Array.isArray(pack.openQuestions)) missing.push('openQuestions');
  if (typeof pack.budget !== 'number' || !Number.isInteger(pack.budget) || pack.budget <= 0) missing.push('budget');
  return missing;
}

export function assertPack(pack: Partial<Pack>): asserts pack is Pack {
  const missing = validatePack(pack);
  if (missing.length > 0) throw new Error('pack missing required segments: ' + missing.join(', '));
}

export function renderDeterministic(pack: Pack, budget = pack.budget): string {
  assertPack(pack);
  if (!Number.isInteger(budget) || budget <= 0) throw new Error('pack budget must be a positive integer');

  let state = pack.state;
  const changed = [...pack.changedSince];
  const refs = [...pack.refs];
  const open = [...pack.openQuestions];

  const build = (): string => [
    '# Pack ' + pack.goalId,
    'asOf: ' + pack.asOf,
    '',
    '## State',
    state,
    '',
    '## Changed since',
    ...(changed.length > 0 ? changed : ['(none)']),
    '',
    '## Refs',
    ...(refs.length > 0 ? refs : ['(none)']),
    '',
    '## Open questions',
    ...(open.length > 0 ? open : ['(none)']),
  ].join('\n');

  let text = build();
  while (text.length > budget && open.length > 0) {
    open.pop();
    text = build();
  }
  while (text.length > budget && changed.length > 0) {
    changed.shift();
    text = build();
  }
  while (text.length > budget && refs.length > 0) {
    refs.pop();
    text = build();
  }
  if (text.length > budget) text = text.slice(0, budget);
  return text;
}

export const deterministicPackStrategy: PackStrategy = {
  name: 'deterministic',
  render: renderDeterministic,
};

export function renderPack(pack: Pack, budget = pack.budget, strategy: PackStrategy = deterministicPackStrategy): string {
  assertPack(pack);
  return strategy.render(pack, budget);
}

function git(repo: string, args: string[]): string {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

export function parseGoals(frame: Frame): Goal[] {
  if (!Array.isArray(frame.goal)) return [];
  return frame.goal.filter((g): g is Goal => {
    if (!g || typeof g !== 'object') return false;
    const id = (g as Record<string, unknown>).id;
    return typeof id === 'string';
  });
}

export function compilePack(goal: Goal, opts: { budget?: number; since?: string } = {}): Pack {
  const repo = goal.resources?.repo ? resolve(goal.resources.repo) : process.cwd();
  const paths = goal.resources?.paths ?? [];
  const since = opts.since ?? '7 days ago';

  const status = git(repo, ['status', '--short']);
  const last = git(repo, ['log', '-1', '--oneline']);
  const state = (status ? 'dirty: ' + status.split('\n').length + ' file(s)' : 'clean') + (last ? ' @ ' + last : '');

  const changedSince = git(repo, ['log', '--since=' + since, '--oneline', '-n', '20'])
    .split('\n')
    .filter(Boolean);

  const openQuestions: string[] = [];
  for (const p of paths) {
    const full = isAbsolute(p) ? p : resolve(repo, p);
    if (!existsSync(full)) continue;
    let text = '';
    try {
      if (statSync(full).isFile()) text = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (/TODO|待定|open question|未决/i.test(line)) {
        openQuestions.push(line.trim().slice(0, 160));
        if (openQuestions.length >= 5) break;
      }
    }
    if (openQuestions.length >= 5) break;
  }

  const pack: Pack = {
    goalId: goal.id,
    asOf: new Date().toISOString(),
    state,
    changedSince,
    refs: paths,
    openQuestions,
    budget: opts.budget ?? 800,
  };
  assertPack(pack);
  return pack;
}

/** Compact goal pack read model shared by prepare and attention tools (existing budget 600 contract). */
export function packSummaryForGoal(goal: Goal): PackSummary | undefined {
  try {
    const pack = compilePack(goal, { budget: 600 });
    return { goalId: pack.goalId, state: pack.state, asOf: pack.asOf, changed: pack.changedSince.length, open: pack.openQuestions.length };
  } catch {
    return undefined;
  }
}
