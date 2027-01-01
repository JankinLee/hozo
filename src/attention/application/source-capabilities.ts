import { existsSync, statSync } from 'node:fs';
import {
  SOURCE_CAPABILITY_MANIFEST,
  SOURCE_CAPABILITY_SOURCES,
  sourceCapabilityLimitNote,
  type SourceCapabilityEvidenceLevel,
  type SourceCapabilityName,
  type SourceCapabilitySource,
  type SourceCapabilitySupport,
  type SourceLimitCode,
  type SourceRequirementCode,
} from '../core/source-capabilities.js';
import { loadSources } from '../infrastructure/sources.js';
import { claudeHookCapabilities } from '../adapters/integrations/claude.js';
import { dshPluginInstalled, dshPluginOptIns, dshRegisteredProfiles } from '../adapters/integrations/dsh.js';
import { codexDaemonControlSocketPresent } from '../adapters/integrations/codex-app-server-websocket.js';
import {
  CLAUDE_MIN_SUPPORTED_VERSION,
  claudeVersionAtLeast,
  parseClaudeVersion,
  probeClaudeVersionSync,
  resolveClaudeExe,
} from '../adapters/replies/claude-reply-runner.js';

/**
 * Runtime capability matrix (G1): manifest facts + current source setup, for honest read-only display.
 *
 * This view is presentation only. It is never consumed by routing, authority/capability grants, Judge,
 * Prepare, daemon actions or receipts; it never adds buttons or turns an unsupported capability into
 * an available one. Setup reads are fail-closed: missing/unreadable configuration yields disabled or
 * needs_setup, never a crash or a fabricated available state. No filesystem path, config content or
 * token is exposed.
 *
 * `evidence` / `evidenceNote` describe the STATIC evidence/receipt type a capability can produce when
 * it is available; they are not proof that evidence or a receipt currently exists. A needs_setup or
 * disabled cell still names its specification type; actual receipts come only from recorded source
 * resolutions/acks, never from this view.
 */

export type SourceCapabilityState = 'available' | 'needs_setup' | 'disabled' | 'unsupported';

export interface SourceCapabilityRequirementView {
  code: SourceRequirementCode;
  met: boolean;
  /** Stable manifest note (explains e.g. the DSH receipt channel OR semantics). */
  note: string;
}

export interface SourceCapabilityCellView {
  capability: SourceCapabilityName;
  support: SourceCapabilitySupport;
  state: SourceCapabilityState;
  requirements: SourceCapabilityRequirementView[];
  /** Static evidence/receipt TYPE this capability can produce when available (not a current receipt). */
  evidence: SourceCapabilityEvidenceLevel;
  /** Human-readable stable note for the static evidence type; also not proof a receipt exists. */
  evidenceNote: string;
  limits: SourceLimitCode[];
}

export interface SourceCapabilitySourceView {
  source: SourceCapabilitySource;
  enabled: boolean;
  capabilities: SourceCapabilityCellView[];
}

export interface SourceCapabilitiesView {
  sources: SourceCapabilitySourceView[];
}

export interface SourceCapabilityFacts {
  /** Enabled flag per built-in source; sources read from a broken config stay absent/false. */
  enabled: Record<string, boolean>;
  claudeObserveHooksInstalled: boolean;
  claudeApprovalHookInstalled: boolean;
  claudeQuestionHooksInstalled: boolean;
  claudeCliAvailable: boolean;
  claudeTranscriptDetected: boolean;
  codexTranscriptDetected: boolean;
  /** Read-only presence of the running shared app-server control socket; presence is not attachment. */
  codexAppServerSocketPresent: boolean;
  /** Live attach state reported by the Hozo daemon; standalone views stay false (needs_setup). */
  codexAppServerAttached: boolean;
  dshPluginInstalled: boolean;
  dshPluginRegistered: boolean;
  dshApprovalsEnabled: boolean;
  dshQuestionsEnabled: boolean;
  dshRepliesEnabled: boolean;
}

export interface SourceCapabilityDiscoveryOptions {
  /** Explicit sources.yaml path (defaults to the normal Hozo sources path). */
  sourcesPath?: string;
  /** Explicit Claude settings.json path (defaults to CLAUDE_CONFIG_DIR / ~/.claude). */
  claudeSettingsPath?: string;
  /** Explicit DSH home (defaults to DSH_HOME / ~/.dsh). */
  dshHome?: string;
  /** Test injection; production resolves the CLI via resolveClaudeExe(). */
  resolveClaudeExe?: () => string;
  /** Test injection; production checks existsSync(exe) and never exposes the path. */
  claudeCliExists?: (exe: string) => boolean;
  /** Test injection for the version probe; production uses the cached short probeClaudeVersionSync. */
  claudeCliVersion?: (exe: string) => string | undefined;
  /** Test injection for the cache clock (defaults to Date.now). */
  claudeCliNow?: () => number;
  /** Test injection for executable invalidation stamp (defaults to mtimeMs:size). */
  claudeCliStamp?: (exe: string) => string;
  /** Test injection for the read-only Codex control-socket presence probe. */
  codexControlSocketPresent?: boolean;
  /** Live daemon attach state; false/absent keeps the Codex approval cell needs_setup. */
  codexAppServerAttached?: boolean;
}

export function emptySourceCapabilityFacts(): SourceCapabilityFacts {
  return {
    enabled: {},
    claudeObserveHooksInstalled: false,
    claudeApprovalHookInstalled: false,
    claudeQuestionHooksInstalled: false,
    claudeCliAvailable: false,
    claudeTranscriptDetected: false,
    codexTranscriptDetected: false,
    codexAppServerSocketPresent: false,
    codexAppServerAttached: false,
    dshPluginInstalled: false,
    dshPluginRegistered: false,
    dshApprovalsEnabled: false,
    dshQuestionsEnabled: false,
    dshRepliesEnabled: false,
  };
}

function requirementMet(code: SourceRequirementCode, enabled: boolean, facts: SourceCapabilityFacts): boolean {
  switch (code) {
    case 'source-enabled': return enabled;
    case 'claude-transcript-or-hooks': return facts.claudeTranscriptDetected === true || facts.claudeObserveHooksInstalled === true;
    case 'claude-hooks': return facts.claudeApprovalHookInstalled === true;
    case 'claude-question-hooks': return facts.claudeQuestionHooksInstalled === true;
    case 'claude-cli': return facts.claudeCliAvailable === true;
    case 'codex-transcript': return facts.codexTranscriptDetected === true;
    case 'codex-app-server-control-socket': return facts.codexAppServerSocketPresent === true;
    case 'codex-app-server-attached': return facts.codexAppServerAttached === true;
    case 'dsh-plugin-installed': return facts.dshPluginInstalled === true;
    case 'dsh-plugin-registered': return facts.dshPluginRegistered === true;
    case 'dsh-approvals-opt-in': return facts.dshApprovalsEnabled === true;
    case 'dsh-questions-opt-in': return facts.dshQuestionsEnabled === true;
    case 'dsh-replies-opt-in': return facts.dshRepliesEnabled === true;
    // Special OR semantics: any one DSH source channel (approvals/questions/replies) yields receipts.
    case 'dsh-receipt-channel-opt-in': return facts.dshApprovalsEnabled === true || facts.dshQuestionsEnabled === true || facts.dshRepliesEnabled === true;
    default: return false;
  }
}

/** Pure composition: manifest order and support facts are preserved; unsupported never becomes available. */
export function evaluateSourceCapabilities(facts: SourceCapabilityFacts): SourceCapabilitiesView {
  const sources: SourceCapabilitySourceView[] = SOURCE_CAPABILITY_MANIFEST.map(spec => {
    const enabled = facts.enabled[spec.source] === true;
    const capabilities: SourceCapabilityCellView[] = spec.capabilities.map(cell => {
      const requirements = cell.requirements.map(req => ({ code: req.code, met: requirementMet(req.code, enabled, facts), note: req.note }));
      let state: SourceCapabilityState;
      if (cell.support === 'unsupported') state = 'unsupported';
      else if (!enabled) state = 'disabled';
      else state = requirements.every(req => req.met) ? 'available' : 'needs_setup';
      return {
        capability: cell.capability,
        support: cell.support,
        state,
        requirements,
        // Static specification only: never a claim that a receipt/evidence currently exists.
        evidence: cell.evidence.level,
        evidenceNote: cell.evidence.note,
        limits: cell.limits.map(limit => limit.code),
      };
    });
    return { source: spec.source, enabled, capabilities };
  });
  return { sources };
}

const CLAUDE_CLI_VERSION_CACHE_TTL_MS = 5 * 60_000;
type ClaudeCliVersionProbe = (exe: string) => string | undefined;
interface ClaudeCliVersionCacheEntry { version: string | undefined; checkedAt: number; stamp: string }
let claudeCliCacheEpoch = 0;
const defaultClaudeCliVersionCache = new Map<string, ClaudeCliVersionCacheEntry>();
const injectedClaudeCliVersionCaches = new WeakMap<ClaudeCliVersionProbe, { epoch: number; entries: Map<string, ClaudeCliVersionCacheEntry> }>();

/** Test helper: clear all process-level Claude CLI version probe caches (default and injected probes). */
export function resetSourceCapabilityCliProbeCache(): void {
  claudeCliCacheEpoch += 1;
  defaultClaudeCliVersionCache.clear();
}

function executableStamp(exe: string): string {
  try {
    const st = statSync(exe);
    return st.mtimeMs + ':' + st.size;
  } catch {
    return 'missing';
  }
}

function cacheEntriesFor(probe: ClaudeCliVersionProbe): Map<string, ClaudeCliVersionCacheEntry> {
  if (probe === probeClaudeVersionSync) return defaultClaudeCliVersionCache;
  let holder = injectedClaudeCliVersionCaches.get(probe);
  if (!holder || holder.epoch !== claudeCliCacheEpoch) {
    holder = { epoch: claudeCliCacheEpoch, entries: new Map() };
    injectedClaudeCliVersionCaches.set(probe, holder);
  }
  return holder.entries;
}

function cachedClaudeVersion(
  exe: string,
  probe: ClaudeCliVersionProbe,
  nowFn: () => number,
  stampFn: (exe: string) => string,
): string | undefined {
  const stamp = stampFn(exe);
  const now = nowFn();
  const entries = cacheEntriesFor(probe);
  const cached = entries.get(exe);
  if (cached && cached.stamp === stamp && now - cached.checkedAt < CLAUDE_CLI_VERSION_CACHE_TTL_MS) return cached.version;
  let version: string | undefined;
  try { version = probe(exe); } catch { version = undefined; }
  if (typeof version !== 'string') version = undefined;
  entries.set(exe, { version, checkedAt: now, stamp });
  return version;
}

/** Read current setup facts. Any read/probe failure degrades that fact to false (never throws). */
export function discoverSourceCapabilityFacts(opts: SourceCapabilityDiscoveryOptions = {}): SourceCapabilityFacts {
  const enabled: Record<string, boolean> = {};
  let claudeTranscriptDetected = false;
  let codexTranscriptDetected = false;
  try {
    const config = loadSources(opts.sourcesPath);
    for (const source of SOURCE_CAPABILITY_SOURCES) enabled[source] = config.sources[source]?.enabled === true;
    const hasExistingPath = (paths: readonly string[] | undefined): boolean => (paths ?? []).some(p => {
      try { return existsSync(p); } catch { return false; }
    });
    claudeTranscriptDetected = hasExistingPath(config.sources.claude?.paths);
    codexTranscriptDetected = hasExistingPath(config.sources.codex?.paths);
  } catch {
    for (const source of SOURCE_CAPABILITY_SOURCES) enabled[source] = false;
    claudeTranscriptDetected = false;
    codexTranscriptDetected = false;
  }
  let hookProbe = { observe: false, approval: false, question: false };
  try { hookProbe = claudeHookCapabilities(opts.claudeSettingsPath); } catch { hookProbe = { observe: false, approval: false, question: false }; }
  // Only probe the Claude CLI when the source is enabled AND the observation precondition is met;
  // otherwise the CLI cannot make reply/receipt available and a cold probe would block for nothing.
  const shouldProbeClaudeCli = enabled.claude === true && (claudeTranscriptDetected || hookProbe.observe === true);
  let cli = false;
  if (shouldProbeClaudeCli) {
    try {
      const resolver = opts.resolveClaudeExe ?? (() => resolveClaudeExe());
      const exe = resolver();
      const exists = opts.claudeCliExists ?? ((p: string) => { try { return existsSync(p); } catch { return false; } });
      if (typeof exe === 'string' && exe.trim().length > 0 && exists(exe)) {
        const probe = opts.claudeCliVersion ?? probeClaudeVersionSync;
        const raw = cachedClaudeVersion(exe, probe, opts.claudeCliNow ?? (() => Date.now()), opts.claudeCliStamp ?? executableStamp);
        const parsed = typeof raw === 'string' ? parseClaudeVersion(raw) : undefined;
        cli = !!parsed && claudeVersionAtLeast(parsed, CLAUDE_MIN_SUPPORTED_VERSION);
      }
    } catch {
      cli = false;
    }
  }
  let dshInstalled = false;
  let dshRegistered = false;
  try { dshInstalled = dshPluginInstalled(opts.dshHome) === true; } catch { dshInstalled = false; }
  try { dshRegistered = dshRegisteredProfiles(opts.dshHome).length > 0; } catch { dshRegistered = false; }
  let optIns = { approvals: false, questions: false, replies: false };
  try { optIns = dshPluginOptIns(opts.dshHome); } catch { optIns = { approvals: false, questions: false, replies: false }; }
  let codexSocketPresent = false;
  try {
    codexSocketPresent = opts.codexControlSocketPresent === undefined
      ? codexDaemonControlSocketPresent()
      : opts.codexControlSocketPresent === true;
  } catch { codexSocketPresent = false; }
  return {
    enabled,
    claudeObserveHooksInstalled: hookProbe.observe === true,
    claudeApprovalHookInstalled: hookProbe.approval === true,
    claudeQuestionHooksInstalled: hookProbe.question === true,
    claudeCliAvailable: cli,
    claudeTranscriptDetected,
    codexTranscriptDetected,
    codexAppServerSocketPresent: codexSocketPresent,
    codexAppServerAttached: opts.codexAppServerAttached === true,
    dshPluginInstalled: dshInstalled,
    dshPluginRegistered: dshRegistered,
    dshApprovalsEnabled: optIns.approvals === true,
    dshQuestionsEnabled: optIns.questions === true,
    dshRepliesEnabled: optIns.replies === true,
  };
}

/** Full read-only view for API/CLI: discovered facts composed with the manifest, never throws. */
export function sourceCapabilitiesView(opts: SourceCapabilityDiscoveryOptions = {}): SourceCapabilitiesView {
  try {
    return evaluateSourceCapabilities(discoverSourceCapabilityFacts(opts));
  } catch {
    return evaluateSourceCapabilities(emptySourceCapabilityFacts());
  }
}

/** Stable human-readable CLI rendering (codes plus manifest notes; no paths or secrets). */
export function renderSourceCapabilitiesText(view: SourceCapabilitiesView): string {
  const lines: string[] = [];
  for (const source of view.sources) {
    lines.push(source.source + ' | ' + (source.enabled ? 'enabled' : 'disabled'));
    for (const cell of source.capabilities) {
      lines.push('  ' + cell.capability + ' | ' + cell.support + ' | ' + cell.state + ' | evidence=' + cell.evidence);
      if (cell.requirements.length > 0) {
        lines.push('    requires: ' + cell.requirements.map(req => req.code + '=' + (req.met ? 'ok' : 'missing')).join(', '));
      }
      if (cell.limits.length > 0) {
        // One limit per line keeps long capability notes readable in terminals/pipes.
        lines.push('    limits:');
        for (const code of cell.limits) lines.push('      ' + code + ' — ' + sourceCapabilityLimitNote(code));
      }
    }
  }
  lines.push('note: evidence= is the static evidence/receipt type a capability can produce when available, not proof that a receipt exists; actual receipts come only from recorded source resolutions/acks.');
  return lines.join('\n') + '\n';
}
