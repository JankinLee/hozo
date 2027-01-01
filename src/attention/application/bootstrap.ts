import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { framePath } from '../infrastructure/home.js';
import { parseFrameContent, updateFrameContent } from './frame.js';
import { DEFAULT_POLICY_IDS, ensurePolicyLibrary } from './policy.js';
import type { Frame } from '../core/types.js';
import { defaultCapabilityGrantsForPreset, normalizeCapabilityGrants } from '../core/capability-grants.js';
import type { CapabilityGrant } from '../core/types.js';

export interface FramePreset {
  id: string;
  goal: string;
  doneWhen: string;
  never: string[];
  outOfScope: string[];
  capabilityGrants: CapabilityGrant[];
}

/**
 * General/default attention policy. It is a COMPLETE usable Frame (not a placeholder): A_attn can
 * run with it once a real Judge/Prepare model is configured. Specific Frames are overrides of this
 * policy; users do not have to author goal/scope/windows before Hozo can be useful.
 */
export const GENERAL_FRAME_PRESET: FramePreset = {
  id: 'general',
  goal: '在注意力预算内，把会阻塞或改变我决定的事交给我；其余吸收、合并或延后。',
  doneWhen: '需要我决定的事没有被低价值请求淹没，也没有因延迟而卡住。',
  never: ['未 @ 我 的群消息'],
  outOfScope: ['纯通知：已发生、无需动作', '群聊里没有 @ 我 的讨论'],
  capabilityGrants: defaultCapabilityGrantsForPreset('general'),
};

export function generalFrameSeed(): FrameSeed {
  return { goal: GENERAL_FRAME_PRESET.goal, doneWhen: GENERAL_FRAME_PRESET.doneWhen, never: [...GENERAL_FRAME_PRESET.never], outOfScope: [...GENERAL_FRAME_PRESET.outOfScope], bootstrap: false, preset: GENERAL_FRAME_PRESET.id };
}

export interface FrameSeed {
  domain?: string;
  goal?: string;
  doneWhen?: string;
  never?: string[];
  outOfScope?: string[];
  bootstrap?: boolean;
  /** Policy preset id (e.g. 'general'); absent = hand-authored/specific Frame. */
  preset?: string;
  /** Explicit capability grants; omitted general preset seeds get the preset default grants. */
  capabilityGrants?: CapabilityGrant[];
}

function ymd(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function yamlGrant(grant: CapabilityGrant): string {
  const fields = ['id: ' + yamlString(grant.id)];
  if (grant.grantedBy !== undefined) fields.push('grantedBy: ' + yamlString(grant.grantedBy));
  if (grant.grantedAt !== undefined) fields.push('grantedAt: ' + yamlString(grant.grantedAt));
  if (grant.evidenceRefs !== undefined) fields.push('evidenceRefs: ' + JSON.stringify(grant.evidenceRefs));
  return '  - { ' + fields.join(', ') + ' }';
}

export function frameTemplate(seed: FrameSeed = {}): string {
  const goal = seed.goal?.trim() || '（待填）我的第一个目标';
  const doneWhen = seed.doneWhen?.trim() || '（待填）什么算完成；改这一行前不要当作已定义';
  const never = (seed.never ?? []).map(s => s.trim()).filter(Boolean);
  const neverLines = never.length > 0 ? never : ['未 @ 我 的群消息'];
  const outOfScope = (seed.outOfScope ?? []).map(s => s.trim()).filter(Boolean);
  const outOfScopeLines = outOfScope.length > 0 ? outOfScope.map(s => '  - ' + yamlString(s)) : ['  - "纯通知：已发生、无需动作"', '  - "群聊里没有 @ 我 的讨论"'];
  const bootstrap = seed.bootstrap !== false;
  const explicitCapabilityGrants = seed.capabilityGrants !== undefined;
  const capabilityGrants = seed.capabilityGrants ?? (seed.preset ? defaultCapabilityGrantsForPreset(seed.preset) : []);
  if (!normalizeCapabilityGrants(capabilityGrants)) throw new Error('capabilityGrants must be an array of grants {id, grantedBy?, grantedAt?, evidenceRefs?} with unique non-empty ids');
  const capabilityGrantLines = capabilityGrants.length > 0
    ? ['capabilityGrants:', ...capabilityGrants.map(yamlGrant)]
    : explicitCapabilityGrants ? ['capabilityGrants: []'] : [];
  const lines = [
    '# Work Frame — first run',
    '# Edit this file or use the in-app setup. The fenced YAML block is the authority.',
    '```yaml',
    'domain: ' + (seed.domain?.trim() || 'work'),
    'version: 1',
    'status: active',
    'phase: landing',
    'owner: owner',
    'asOf: ' + ymd(),
    'reviewDue: ' + ymd(14),
    ...(bootstrap ? ['bootstrap: true'] : []),
    ...(!bootstrap && seed.preset ? ['preset: ' + seed.preset] : []),
    ...capabilityGrantLines,
    'todo: []',
    '',
    'goal:',
    '  - id: g1',
    '    text: ' + yamlString(goal),
    '    doneWhen: ' + yamlString(doneWhen),
    '    weight: 1',
    '    resources:',
    '      repo: .',
    '      paths: []',
    '      decisions: []',
    '',
    'dimensions:',
    '  origin: [external, sentinel]',
    '  cadence: [adhoc, daily, weekly, monthly]',
    '',
    'inScope:',
    '  - { id: decide, text: "需要我拍板、我不拍就会停住的事" }',
    '  - { id: deadline, text: "有硬截止、错过不可逆的事" }',
    '  - { id: signal, text: "会改变 48h 内计划的信号" }',
    '  - { id: outcome, text: "我明确订阅的结果" }',
    '',
    'outOfScope:',
    ...outOfScopeLines,
    '',
    'never:',
    ...neverLines.map(n => '  - ' + yamlString(n)),
    '',
    'notManaged: []',
    '',
    'oracle:',
    '  checks:',
    '    - "它改变了我接下来 24h 的某个决定"',
    '    - "它的截止时间在 48h 内"',
    '  doesNotMeasure:',
    '    - "它是否紧急（那是请求方说的）"',
    '    - "它是否有趣"',
    '    - "它是否来自重要的产品（来源不是判据）"',
    '',
    'windows:',
    '  - { id: w1, start: "09:30", end: "11:00", depth: deep, days: [mon, tue, wed, thu, fri] }',
    '  - { id: w2, start: "15:00", end: "16:30", depth: deep, days: [mon, tue, wed, thu, fri] }',
    '  - { id: w3, start: "13:30", end: "13:45", depth: glance, days: [mon, tue, wed, thu, fri] }',
    '  - { id: w4, start: "17:30", end: "17:45", depth: glance, days: [mon, tue, wed, thu, fri] }',
    '',
    'budget:',
    '  deepPerDay: 6',
    '  glancePerDay: 20',
    '  interruptionsPerHour: 3',
    '',
    'allocation:',
    '  reserve:',
    '    exception: 0.65',
    '    monitor: 0.25',
    '    investment: 0.10',
    '  borrow: true',
    '',
    'quiet:',
    '  - { start: "22:00", end: "08:30", days: [all] }',
    '',
    'priorityRules:',
    '  - { class: deadline, minPriority: 2 }',
    '  - { class: decide, minPriority: 2 }',
    '  - { class: signal, minPriority: 1 }',
    '  - { class: outcome, minPriority: 0 }',
    '',
    'autonomy:',
    '  level: 3',
    '  actionGrants: []',
    '',
    'policies:',
    ...DEFAULT_POLICY_IDS.map(id => '  - ' + id),
    '```',
    '',
  ];
  return lines.join(String.fromCharCode(10));
}

export function writeFrame(path: string, seed: FrameSeed): void {
  const text = frameTemplate({ ...seed, bootstrap: false });
  parseFrameContent(text);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

export interface FrameRepairResult { repaired: boolean; path: string; backupPath?: string }

export interface EnsureFrameResult {
  created: boolean;
  path: string;
  repaired?: boolean;
  backupPath?: string;
  policyLibraryCreated?: boolean;
  policyLibraryPath?: string;
}

const FIRST_RUN_FRAME_HEADER = '# Work Frame — first run';

function isFirstRunFrameContent(content: string, frame: Frame): boolean {
  return content.startsWith(FIRST_RUN_FRAME_HEADER) || isBootstrapFrame(frame);
}

function backupStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function policyLibraryPathForFrame(frameFilePath: string): string {
  const dir = dirname(frameFilePath);
  return basename(dir) === 'frames' ? join(dirname(dir), 'policies.yaml') : join(dir, 'policies.yaml');
}

/**
 * One-time repair for Frames written by the old first-run template (it omitted the `policies` list).
 * Only first-run-template lineage frames with NO `policies` key are touched; an explicit list (even empty)
 * is respected. The goal is never rewritten and a timestamped backup is written before the frame changes.
 */
export function repairFirstRunFramePolicies(path: string = framePath()): FrameRepairResult {
  if (!existsSync(path)) return { repaired: false, path };
  let before: string;
  try { before = readFileSync(path, 'utf8'); } catch { return { repaired: false, path }; }
  let frame: Frame;
  try { frame = parseFrameContent(before); } catch { return { repaired: false, path }; }
  if (frame.raw?.policies !== undefined) return { repaired: false, path };
  if (!isFirstRunFrameContent(before, frame)) return { repaired: false, path };
  const next = updateFrameContent(before, { policies: [...DEFAULT_POLICY_IDS] });
  const after = parseFrameContent(next);
  if (JSON.stringify(frame.goal) !== JSON.stringify(after.goal)) throw new Error('policy repair must not change goal');
  const backupPath = path + '.bak-' + backupStamp();
  copyFileSync(path, backupPath);
  writeFileSync(path, next, 'utf8');
  return { repaired: true, path, backupPath };
}

export function ensureFrame(path = framePath()): EnsureFrameResult {
  let created = false;
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, frameTemplate({ bootstrap: true }), 'utf8');
    created = true;
  }
  let repaired = false;
  let backupPath: string | undefined;
  if (!created) {
    const repair = repairFirstRunFramePolicies(path);
    repaired = repair.repaired;
    backupPath = repair.backupPath;
    // Other domains share the same first-run template lineage: repair them too (each with its own backup).
    const dir = dirname(path);
    if (basename(dir) === 'frames') {
      try {
        for (const name of readdirSync(dir)) {
          if (!name.endsWith('.md')) continue;
          const other = join(dir, name);
          if (other === path) continue;
          repairFirstRunFramePolicies(other);
        }
      } catch {}
    }
  }
  // A clean profile must also have the default policy library, wherever its attention dir lives.
  const library = ensurePolicyLibrary(policyLibraryPathForFrame(path));
  return {
    created, path,
    ...(repaired ? { repaired: true, ...(backupPath ? { backupPath } : {}) } : {}),
    policyLibraryCreated: library.created,
    policyLibraryPath: library.path,
  };
}

export interface GeneralFrameDefaults {
  goal: string;
  doneWhen: string;
  never: string[];
  outOfScope: string[];
  windows: Frame['windows'];
  budget: Frame['budget'];
  priorityRules: Frame['priorityRules'];
  quiet: Frame['quiet'];
  allocation: Frame['allocation'];
  capabilityGrants: CapabilityGrant[];
}

/** The full default policy behind the general preset, parsed from the same template users get on init. */
export function generalFrameDefaults(): GeneralFrameDefaults {
  const parsed = parseFrameContent(frameTemplate(generalFrameSeed()));
  const goal0 = parsed.goal[0] as Record<string, unknown> | undefined;
  return {
    goal: typeof goal0?.text === 'string' ? goal0.text : GENERAL_FRAME_PRESET.goal,
    doneWhen: typeof goal0?.doneWhen === 'string' ? goal0.doneWhen : GENERAL_FRAME_PRESET.doneWhen,
    never: [...parsed.never],
    outOfScope: [...parsed.outOfScope],
    windows: parsed.windows,
    budget: parsed.budget,
    priorityRules: parsed.priorityRules,
    quiet: parsed.quiet,
    allocation: parsed.allocation,
    capabilityGrants: (parsed.capabilityGrants ?? []).map(grant => ({ ...grant, ...(grant.evidenceRefs ? { evidenceRefs: [...grant.evidenceRefs] } : {}) })),
  };
}

export type FrameProvenanceField = 'goal' | 'doneWhen' | 'never' | 'outOfScope' | 'windows' | 'budget' | 'priorityRules' | 'quiet' | 'allocation' | 'capabilityGrants';
export type FrameProvenanceSource = 'preset' | 'override' | 'specific';
export interface FrameProvenance { preset: 'general' | 'specific'; fields: Record<FrameProvenanceField, FrameProvenanceSource>; overrides: FrameProvenanceField[]; }

function stableValue(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableValue).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value as Record<string, unknown>).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined)
      .map(key => JSON.stringify(key) + ':' + stableValue((value as Record<string, unknown>)[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

/** Per-field provenance for the UI: preset defaults vs explicit overrides; hand-authored Frames stay specific. */
export function frameProvenance(frame: Frame): FrameProvenance {
  const defaults = generalFrameDefaults();
  const goal0 = frame.goal[0] as Record<string, unknown> | undefined;
  const values: Record<FrameProvenanceField, unknown> = {
    goal: typeof goal0?.text === 'string' ? goal0.text : '',
    doneWhen: typeof goal0?.doneWhen === 'string' ? goal0.doneWhen : '',
    never: frame.never,
    outOfScope: frame.outOfScope,
    windows: frame.windows,
    budget: frame.budget,
    priorityRules: frame.priorityRules,
    quiet: frame.quiet,
    allocation: frame.allocation,
    // A legacy general Frame without the field inherits the preset default; an explicit [] or edited list is an override.
    capabilityGrants: frame.capabilityGrants ?? defaults.capabilityGrants,
  };
  const isGeneral = frame.raw?.preset === GENERAL_FRAME_PRESET.id;
  const fields = {} as Record<FrameProvenanceField, FrameProvenanceSource>;
  for (const key of Object.keys(values) as FrameProvenanceField[]) {
    fields[key] = !isGeneral ? 'specific' : stableValue(values[key]) === stableValue((defaults as unknown as Record<string, unknown>)[key]) ? 'preset' : 'override';
  }
  return { preset: isGeneral ? 'general' : 'specific', fields, overrides: (Object.keys(fields) as FrameProvenanceField[]).filter(key => fields[key] === 'override') };
}

export function isBootstrapFrame(frame: Frame): boolean {
  if (frame.raw?.bootstrap === true) return true;
  return frame.goal.some(g => {
    if (!g || typeof g !== 'object') return false;
    const record = g as Record<string, unknown>;
    return String(record.text ?? '').includes('待填') || String(record.doneWhen ?? '').includes('待填');
  });
}
