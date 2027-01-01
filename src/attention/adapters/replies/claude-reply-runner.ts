import { execFile as nodeExecFile, execFileSync as nodeExecFileSync, spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../../infrastructure/ledger.js';
import {
  CLAUDE_REPLY_LIVE_CHECK_TIMEOUT_MS,
  CLAUDE_REPLY_RESULT_SUMMARY_MAX_CHARS,
  CLAUDE_REPLY_TIMEOUT_MS,
  finishClaudeReply,
  latestClaudeRepliesById,
  markClaudeReplyInit,
  markClaudeReplyRunning,
  type ClaudeReplyFinish,
} from './claude-reply.js';

/**
 * R16 Claude CLI reply runner.
 * Concepts adapted (read-only reference, no cross-project imports) from HarnessOS:
 *  - src/cli/claude-adapter.ts ClaudeAdapter.buildResumeArgs: --resume <id> before output args
 *  - src/cli/claude-adapter.ts ClaudeAdapter.parseEvents: NDJSON line parse tolerant of non-JSON
 *  - src/cli/spawn-cli.ts killCli: taskkill /t /f for the process tree on win32
 * Deliberately NOT reused: --dangerously-skip-permissions and spawnCli shell:true/cmd.exe quoting
 * (Hozo spawns the resolved native claude.exe directly with shell:false).
 */

/** Oldest Claude Code CLI that supports --permission-prompts (documented minimum). */
export const CLAUDE_MIN_SUPPORTED_VERSION = '2.1.259';
/** Cap for one stdout NDJSON line; oversized lines are drained and ignored, never JSON.parse'd. */
export const CLAUDE_STREAM_MAX_LINE_CHARS = 4 * 1024 * 1024;
/** Short timeout for the read-only status `claude --version` probe (results are cached by the capability view). */
export const CLAUDE_VERSION_PROBE_TIMEOUT_MS = 2500;

export interface ClaudeSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  shell: false;
  windowsHide: true;
  stdio: ['pipe', 'pipe', 'pipe'];
}

export type ClaudeSpawnFn = (exe: string, args: string[], options: ClaudeSpawnOptions) => ChildProcess;

export interface ClaudeLiveCheckContext {
  exe: string;
  sessionId: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export interface ClaudeLiveCheckResult {
  live: boolean;
  detail?: string;
}

export type ClaudeLiveChecker = (ctx: ClaudeLiveCheckContext) => Promise<ClaudeLiveCheckResult>;

export interface ClaudeVersionCheckContext {
  exe: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  cwd?: string;
}

export type ClaudeVersionChecker = (ctx: ClaudeVersionCheckContext) => Promise<string>;

export interface ClaudeReplyRunnerOptions {
  ledgerPath: string;
  env?: NodeJS.ProcessEnv;
  /** Explicit executable override (also the production env override is HOZO_CLAUDE_BIN). */
  claudeExe?: string;
  spawnFn?: ClaudeSpawnFn;
  checkLive?: ClaudeLiveChecker;
  versionCheck?: ClaudeVersionChecker;
  versionCheckTimeoutMs?: number;
  /** Test hook: cap for one stdout line (defaults to CLAUDE_STREAM_MAX_LINE_CHARS). */
  maxLineChars?: number;
  now?: () => number;
  timeoutMs?: number;
  liveCheckTimeoutMs?: number;
}

export interface ClaudeReplyRunner {
  /** Start one already-persisted submitting record once. The runner never auto-retries. */
  start(replyId: string): Promise<void>;
  close(): Promise<void> | void;
}

interface ActiveRun {
  replyId: string;
  sessionId: string;
  settled: boolean;
  timer?: NodeJS.Timeout;
  child?: ChildProcess;
}

function clip(value: unknown, max = 500): string {
  const text = value instanceof Error ? value.message : String(value ?? '');
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/**
 * The exact supported R16 one-shot resume invocation. Arg order follows HarnessOS
 * claude-adapter.ts buildResumeArgs (resume before output args). Prompt text is supplied on stdin,
 * never argv. No --fork-session, no --bg, no bypass-permission flags, no --bare/--safe-mode/--restricted.
 */
export function claudeReplyArgs(sessionId: string): string[] {
  return [
    '--resume', sessionId,
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', 'manual',
    '--permission-prompts', 'none',
  ];
}

export interface ParsedClaudeStreamLine {
  init?: string;
  result?: Record<string, unknown>;
}

/**
 * Minimal NDJSON line classifier adapted from HarnessOS ClaudeAdapter.parseEvents (only the
 * init/result subset Hozo needs; malformed or unrelated lines are ignored).
 */
export function parseClaudeStreamLine(raw: string): ParsedClaudeStreamLine | undefined {
  const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  if (!line.trim()) return undefined;
  let msg: any;
  try { msg = JSON.parse(line); } catch { return undefined; }
  if (!msg || typeof msg !== 'object') return undefined;
  if (msg.type === 'system' && msg.subtype === 'init') {
    return { init: typeof msg.session_id === 'string' ? msg.session_id : '' };
  }
  if (msg.type === 'result') return { result: msg as Record<string, unknown> };
  return undefined;
}

export function parseClaudeVersion(output: string): string | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  return match ? match[1] + '.' + match[2] + '.' + match[3] : undefined;
}

export function claudeVersionAtLeast(actual: string, minimum: string = CLAUDE_MIN_SUPPORTED_VERSION): boolean {
  const a = actual.split('.').map(Number);
  const b = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return true;
}

/** Read-only status probe: run `exe --version` briefly and parse it; timeout/error/unparsable => undefined (fail closed). */
export function probeClaudeVersionSync(exe: string, timeoutMs: number = CLAUDE_VERSION_PROBE_TIMEOUT_MS): string | undefined {
  try {
    const stdout = nodeExecFileSync(exe, ['--version'], {
      timeout: timeoutMs,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseClaudeVersion(String(stdout));
  } catch {
    return undefined;
  }
}

/** Gate before spawn: claude --version must parse and be >= CLAUDE_MIN_SUPPORTED_VERSION. */
export function createDefaultClaudeVersionChecker(timeoutMs: number = CLAUDE_REPLY_LIVE_CHECK_TIMEOUT_MS): ClaudeVersionChecker {
  return (ctx) => new Promise((resolve, reject) => {
    nodeExecFile(ctx.exe, ['--version'], {
      ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
      env: ctx.env,
      timeout: ctx.timeoutMs || timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) { reject(new Error('claude --version failed: ' + clip(stderr || error.message, 300))); return; }
      const version = parseClaudeVersion(String(stdout));
      if (!version) { reject(new Error('could not parse claude --version output')); return; }
      resolve(version);
    });
  });
}

/**
 * Process-tree termination adapted from HarnessOS src/cli/spawn-cli.ts killCli.
 * Windows needs taskkill /t /f; other platforms use child.kill(signal). No user text is involved.
 */
export function killClaudeProcessTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (!child.pid || process.platform !== 'win32') {
    try { child.kill(signal); } catch {}
    return;
  }
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const absoluteTaskkill = join(sysRoot, 'System32', 'taskkill.exe');
  const taskkillExe = existsSync(absoluteTaskkill) ? absoluteTaskkill : 'taskkill';
  try {
    const killer = nodeSpawn(taskkillExe, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    // Async spawn failure (e.g. missing taskkill) must never become an unhandled 'error' event.
    killer.on('error', () => { try { child.kill(signal); } catch {} });
    killer.unref?.();
  } catch {
    try { child.kill(signal); } catch {}
  }
}

/** Resolve the actual native CLI executable (PATH on Windows has only .cmd/.ps1 shims). */
export function resolveClaudeExe(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.HOZO_CLAUDE_BIN === 'string' ? env.HOZO_CLAUDE_BIN.trim() : '';
  if (override) return override;
  const home = env.USERPROFILE || homedir();
  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    candidates.push(join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
    candidates.push(join(home, '.local', 'bin', 'claude.exe'));
  } else {
    candidates.push(join(home, '.local', 'bin', 'claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude');
  }
  for (const candidate of candidates) {
    try { if (existsSync(candidate)) return candidate; } catch {}
  }
  throw new Error('Claude CLI executable not found; set HOZO_CLAUDE_BIN');
}

/**
 * Supported read-only live-session preflight: "claude agents --json" lists every live interactive and
 * background session. It is called with the same user env/exe. Any matching sessionId means the
 * conversation is still open somewhere; Hozo refuses instead of colliding with the terminal.
 */
export function createDefaultClaudeLiveChecker(timeoutMs: number = CLAUDE_REPLY_LIVE_CHECK_TIMEOUT_MS): ClaudeLiveChecker {
  return (ctx) => new Promise((resolve, reject) => {
    nodeExecFile(ctx.exe, ['agents', '--json'], {
      cwd: ctx.cwd,
      env: ctx.env,
      timeout: ctx.timeoutMs || timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = clip(stderr || error.message, 300);
        reject(new Error('claude agents --json failed: ' + detail));
        return;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(String(stdout)); } catch {
        reject(new Error('claude agents --json returned invalid JSON'));
        return;
      }
      if (!Array.isArray(parsed)) {
        reject(new Error('claude agents --json did not return an array'));
        return;
      }
      const hit = parsed.find((entry: any) => entry && typeof entry === 'object' && entry.sessionId === ctx.sessionId);
      resolve(hit ? { live: true, detail: typeof hit.kind === 'string' ? hit.kind : undefined } : { live: false });
    });
  });
}

/**
 * Spawns a one-shot Claude CLI resume and records its lifecycle in the Hozo ledger:
 * submitting (persisted by requestClaudeReply) → running → succeeded | failed | unconfirmed.
 * No automatic retries ever occur here.
 */
export function createClaudeReplyRunner(opts: ClaudeReplyRunnerOptions): ClaudeReplyRunner {
  const env = opts.env ?? process.env;
  const clock = opts.now ?? (() => Date.now());
  const timeoutMs = opts.timeoutMs ?? CLAUDE_REPLY_TIMEOUT_MS;
  const liveTimeoutMs = opts.liveCheckTimeoutMs ?? CLAUDE_REPLY_LIVE_CHECK_TIMEOUT_MS;
  const versionTimeoutMs = opts.versionCheckTimeoutMs ?? CLAUDE_REPLY_LIVE_CHECK_TIMEOUT_MS;
  const maxLineChars = opts.maxLineChars ?? CLAUDE_STREAM_MAX_LINE_CHARS;
  const spawnFn: ClaudeSpawnFn = opts.spawnFn ?? ((exe, args, options) => nodeSpawn(exe, args, options));
  const checkLive: ClaudeLiveChecker = opts.checkLive ?? createDefaultClaudeLiveChecker(liveTimeoutMs);
  const checkVersion: ClaudeVersionChecker = opts.versionCheck ?? createDefaultClaudeVersionChecker(versionTimeoutMs);
  const active = new Map<string, ActiveRun>();
  let closed = false;
  const ledger = (): Ledger => new Ledger(opts.ledgerPath);

  function finish(run: ActiveRun, outcome: ClaudeReplyFinish): void {
    if (run.settled) return;
    run.settled = true;
    if (run.timer) clearTimeout(run.timer);
    try {
      finishClaudeReply(ledger(), run.replyId, outcome, new Date(clock()));
    } catch (error) {
      console.error('[claude-reply] failed to persist outcome: ' + clip(error));
    }
    if (active.get(run.replyId) === run) active.delete(run.replyId);
  }

  async function start(replyId: string): Promise<void> {
    if (closed || active.has(replyId)) return;
    let rec = latestClaudeRepliesById(ledger().all()).get(replyId);
    if (!rec || rec.state !== 'submitting') return;
    if ([...active.values()].some(r => !r.settled && r.sessionId === rec!.sessionId)) return;
    const run: ActiveRun = { replyId, sessionId: rec.sessionId, settled: false };
    active.set(replyId, run);
    try {
      if (!isDirectory(rec.cwd)) {
        finish(run, { state: 'failed', errorCode: 'cwd_missing', error: 'Claude session working directory is unavailable' });
        return;
      }
      let exe: string;
      try { exe = opts.claudeExe ?? resolveClaudeExe(env); } catch (error) {
        finish(run, { state: 'failed', errorCode: 'claude_unavailable', error: clip(error) });
        return;
      }
      let version: string;
      try {
        version = await checkVersion({ exe, env, cwd: rec.cwd, timeoutMs: versionTimeoutMs });
      } catch (error) {
        if (!run.settled) finish(run, { state: 'failed', errorCode: 'claude_unavailable', error: clip(error) });
        return;
      }
      if (run.settled || closed) return;
      if (!claudeVersionAtLeast(version)) {
        finish(run, {
          state: 'failed', errorCode: 'claude_version_unsupported',
          error: 'Claude Code ' + version + ' is older than ' + CLAUDE_MIN_SUPPORTED_VERSION + ' (needs --permission-prompts)',
        });
        return;
      }
      let live: ClaudeLiveCheckResult;
      try {
        live = await checkLive({ exe, sessionId: rec.sessionId, cwd: rec.cwd, env, timeoutMs: liveTimeoutMs });
      } catch (error) {
        if (!run.settled) finish(run, { state: 'failed', errorCode: 'live_check_failed', error: clip(error) });
        return;
      }
      if (run.settled || closed) return;
      rec = latestClaudeRepliesById(ledger().all()).get(replyId);
      if (!rec || rec.state !== 'submitting') {
        run.settled = true;
        if (active.get(replyId) === run) active.delete(replyId);
        return;
      }
      if (live.live) {
        finish(run, {
          state: 'failed', errorCode: 'session_active',
          error: 'Claude session is still live (terminal or background); exit it first, then retry',
        });
        return;
      }
      const running = markClaudeReplyRunning(ledger(), replyId, new Date(clock()));
      if (!running) {
        run.settled = true;
        if (active.get(replyId) === run) active.delete(replyId);
        return;
      }
      let child: ChildProcess;
      try {
        child = spawnFn(exe, claudeReplyArgs(rec.sessionId), { cwd: rec.cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (error) {
        finish(run, { state: 'failed', errorCode: 'spawn_failed', error: clip(error) });
        return;
      }
      run.child = child;

      let initSeen = false;
      let initSessionId = '';
      let lastResult: Record<string, unknown> | null = null;
      let outBuf = '';
      let stderrTail = '';
      let lineOverflow = false;

      const consumeLine = (raw: string): void => {
        const parsed = parseClaudeStreamLine(raw);
        if (!parsed) return;
        if (parsed.init !== undefined && !initSeen) {
          initSeen = true;
          initSessionId = parsed.init;
          if (!run.settled) markClaudeReplyInit(ledger(), replyId, initSessionId, new Date(clock()));
        } else if (parsed.result) {
          lastResult = parsed.result;
        }
      };

      const resultFields = (r: Record<string, unknown>): Partial<ClaudeReplyFinish> => {
        const fields: Partial<ClaudeReplyFinish> = {};
        if (typeof r.session_id === 'string') fields.resultSessionId = r.session_id;
        if (typeof r.subtype === 'string') fields.resultSubtype = r.subtype;
        if (typeof r.is_error === 'boolean') fields.isError = r.is_error;
        if (Array.isArray(r.permission_denials)) fields.permissionDenials = r.permission_denials.length;
        if (typeof r.result === 'string') fields.resultSummary = r.result.slice(0, CLAUDE_REPLY_RESULT_SUMMARY_MAX_CHARS);
        return fields;
      };

      run.timer = setTimeout(() => {
        if (run.settled) return;
        finish(run, { state: 'unconfirmed', errorCode: 'timeout', error: 'Claude reply was not confirmed before timeout' });
        killClaudeProcessTree(child);
      }, timeoutMs);
      run.timer.unref?.();

      child.on('error', (error: Error) => {
        if (run.settled) return;
        // Only an error before a real process existed is a safe pre-spawn retry; an error after spawn
        // (e.g. kill/send failure) is ambiguous and must be unconfirmed, never retryable.
        if (!child.pid && !initSeen && !lastResult) finish(run, { state: 'failed', errorCode: 'spawn_failed', error: clip(error) });
        else finish(run, { state: 'unconfirmed', errorCode: 'io_error', error: clip(error), ...(lastResult ? resultFields(lastResult) : {}) });
      });

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: Buffer | string) => {
        outBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        let idx = outBuf.indexOf('\n');
        while (idx >= 0) {
          const line = outBuf.slice(0, idx);
          outBuf = outBuf.slice(idx + 1);
          if (lineOverflow) {
            lineOverflow = false;
          } else if (line.length <= maxLineChars) {
            consumeLine(line);
          }
          idx = outBuf.indexOf('\n');
        }
        if (outBuf.length > maxLineChars) {
          // Oversized (often ignored assistant/tool) line: drain until the next newline without buffering.
          outBuf = '';
          lineOverflow = true;
        }
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrTail = (stderrTail + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))).slice(-4000);
      });

      child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        if (run.settled) return;
        if (outBuf) {
          if (!lineOverflow && outBuf.length <= maxLineChars) consumeLine(outBuf);
          outBuf = '';
          lineOverflow = false;
        }
        const exitCode = typeof code === 'number' ? code : null;
        const stderrText = clip(stderrTail, 300);
        if (lastResult) {
          const r = lastResult;
          const resultSession = typeof r.session_id === 'string' ? r.session_id : '';
          const subtype = typeof r.subtype === 'string' ? r.subtype : '';
          const fields: ClaudeReplyFinish = {
            state: 'failed',
            exitCode,
            ...resultFields(r),
            // Keep the init-observed id as actualSessionId on mismatch; resultSessionId preserves the result id.
            ...(initSessionId || resultSession ? { actualSessionId: initSessionId || resultSession } : {}),
          };
          if (!initSeen) {
            finish(run, { ...fields, errorCode: 'init_missing', error: 'Claude stream-json did not include system/init; refusing to call this success' });
          } else if (initSessionId !== run.sessionId || resultSession !== run.sessionId) {
            finish(run, { ...fields, errorCode: 'session_id_mismatch', error: 'Claude resumed a different session than the target' });
          } else if (subtype !== 'success' || r.is_error !== false) {
            const detail = Array.isArray(r.errors) && r.errors.length ? String(r.errors[0]) : ('Claude result ' + (subtype || 'unknown'));
            finish(run, { ...fields, errorCode: 'result_error', error: clip(detail) });
          } else if (exitCode !== 0) {
            finish(run, { ...fields, errorCode: 'exit_nonzero', error: 'Claude exited with ' + (exitCode === null ? ('signal ' + (signal || 'unknown')) : ('code ' + exitCode)) });
          } else {
            finish(run, { ...fields, state: 'succeeded' });
          }
          return;
        }
        if (initSeen) {
          finish(run, {
            state: 'unconfirmed', errorCode: 'no_result', exitCode,
            actualSessionId: initSessionId || undefined,
            error: stderrText || 'Claude CLI ended without a result event',
          });
          return;
        }
        if (exitCode !== 0) {
          finish(run, {
            state: 'failed', errorCode: 'startup_failed', exitCode,
            error: stderrText || ('Claude CLI exited without init/result' + (exitCode === null ? ' (signal ' + (signal || 'unknown') + ')' : ' (code ' + exitCode + ')')),
          });
          return;
        }
        finish(run, { state: 'unconfirmed', errorCode: 'no_result', exitCode, error: stderrText || 'Claude CLI ended without a JSON result' });
      });

      child.stdin?.on('error', () => {});
      try { child.stdin?.end(rec.text, 'utf8'); } catch {}
    } catch (error) {
      if (!run.settled) finish(run, { state: 'failed', errorCode: 'runner_error', error: clip(error) });
    }
  }

  async function close(): Promise<void> {
    closed = true;
    for (const run of [...active.values()]) {
      if (!run.settled) {
        finish(run, { state: 'unconfirmed', errorCode: 'daemon_stopped', error: 'Hozo daemon stopped while the Claude reply was in flight' });
      }
      if (run.child) killClaudeProcessTree(run.child);
    }
  }

  return { start, close };
}
