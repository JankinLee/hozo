import dotenv from 'dotenv';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import {
  activeDomain,
  activeDomainPath,
  attentionDir,
  domainFramePath,
  framePath as defaultFramePath,
  ledgerPath as defaultLedgerPath,
  hookStatePath as defaultHookStatePath,
  sourcesStatePath,
  policiesPath,
} from './home.js';
import { attentionModelId, createAttentionModel } from '../model.js';
import { loadFrame, FrameError } from './frame.js';
import { ensureFrame } from './bootstrap.js';
import { Ledger } from './ledger.js';
import { detectEscapes } from './core/escape.js';
import { renderBridge } from './bridge.js';
import { judgeRequest } from './judge.js';
import { ingestRequest } from './ingest.js';
import { prepareRequest, prepareWithModel } from './prepare.js';
import { summarize } from './core/metrics.js';
import { canDeliver, computeSpend, isDeliveryForm } from './core/budget.js';
import { defaultActForm } from './core/delivery-window.js';
import { hozoVersion } from './version.js';
import { renderTrace, traceRequest } from './core/trace.js';
import { DEFAULT_ACT_POLICY, executeDraft } from './act.js';
import { rejudgeById } from './rejudge.js';
import { ATTN_UNAVAILABLE_REASON, attentionModelReadiness } from './model-readiness.js';
import { repairLegacyOutcomeAllocations } from './outcome-repair.js';
import { appendAllocationWithCalibration } from './autonomy-decision.js';
import { deriveMemories } from './autonomy-memory.js';
import { attachDistinction } from './core/distinction.js';
import { buildReport, renderReport } from './core/report.js';
import { startOptimization, verifyOptimization, readOptimization, listOptimizations, formatSnapshot, formatDelta } from './optimize.js';
import { inferActionRegrets, learningAppliedEvent, learningApplyError, learningRevocationEvent, learningSupersedeEvents, learningUseSummary, startLearningOptimization, summarizeLearning, verifyLearningOptimization } from './learning.js';
import { listLearningProposals, reviewMemory, writeMemoryReviewCache } from './memory-review.js';
import { readSelfUse, renderSelfUse, selfUseStatus, startSelfUse } from './selfuse.js';
import { startUiServer } from './ui.js';
import { confirmL2, denyL2, proposeL2 } from './l2.js';
import { readJsonlSource } from './source.js';
import { compilePack, parseGoals, renderPack } from './pack.js';
import { loadPolicies, policyHitStats } from './policy.js';
import { addSource, detectSources, enableSource, isSourceEnabled, loadSources, removeSource, saveSources } from './sources.js';
import { readCodex } from './adapters/codex.js';
import { readClaude } from './adapters/claude.js';
import { readJsonArray, readJsonlSourceFile, type GenericConfig, type GenericCursor } from './adapters/generic.js';
import { normalizeFeishuEvent } from './adapters/feishu.js';
import { startHookServer } from './hook-server.js';
import { claudeSettingsPath, installClaudeHooks, normalizeClaudeHook, uninstallClaudeHooks } from './integrations/claude.js';
import { dshPluginInstalled, dshReplyHookUrls, installDshPlugin, normalizeDshEvent, uninstallDshPlugin } from './integrations/dsh.js';
import { loadDaemonConfig, startAttentionDaemon } from './daemon.js';
import type { AttentionRequest, Form, LedgerEvent, PreparedAction, RegretKind } from './core/types.js';

dotenv.config();
dotenv.config({ path: join(process.env.HOZO_HOME ?? join(homedir(), '.hozo'), '.env') });
function syncEnabledClaudeHooks(url: string, token: string): void {
  try {
    if (!isSourceEnabled('claude')) return;
    const result = installClaudeHooks({ url, token, confirm: true });
    if (result.changed) console.log('Claude hooks refreshed: ' + result.diff.join(', '));
  } catch (error) {
    console.error('[attention] Claude hook refresh failed: ' + (error instanceof Error ? error.message : String(error)));
  }
}


const args = process.argv.slice(2);
const cmd = args[0] ?? 'digest';
const domainFlag = flag('domain');
const framePath = process.env.HOZO_FRAME ?? (domainFlag ? domainFramePath(domainFlag) : defaultFramePath());
const ledgerPath = process.env.HOZO_LEDGER ?? defaultLedgerPath();

function flag(name: string): string | undefined {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : undefined;
}

function allocations(ledger: Ledger): Array<Extract<LedgerEvent, { kind: 'allocation' }>> {
  return ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation');
}

function designLine(): string | undefined {
  if (!args.includes('--pack')) return flag('design');
  try {
    const frame = loadFrame(framePath);
    const goals = parseGoals(frame);
    const want = flag('goal');
    const goal = want ? goals.find(g => g.id === want) : goals[0];
    if (!goal) return flag('design');
    const pack = compilePack(goal);
    const open = pack.openQuestions[0] ? '；open: ' + pack.openQuestions[0].slice(0, 80) : '';
    return pack.state + open;
  } catch {
    return flag('design');
  }
}

function judgeModel(stage: 'judge' | 'prepare' = 'judge'): any | undefined {
  return createAttentionModel(stage) ?? undefined;
}

function hookStatePath(): string {
  return defaultHookStatePath();
}

function loadHookState(): { token: string; port: number; url: string } | null {
  try {
    const raw = readFileSync(hookStatePath(), 'utf8');
    const state = JSON.parse(raw) as Record<string, unknown>;
    if (typeof state.token === 'string' && typeof state.url === 'string') {
      return { token: state.token, port: Number(state.port) || 0, url: state.url };
    }
  } catch {}
  return null;
}

function cursorPath(): string {
  return sourcesStatePath();
}

function loadCursor(): Record<string, any> {
  const p = cursorPath();
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as Record<string, Record<string, number>>;
  } catch {
    return {};
  }
}

function saveCursor(cursor: Record<string, any>): void {
  const p = cursorPath();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(cursor, null, 2), 'utf8');
}

async function main(): Promise<void> {
  if (cmd === 'version') {
    console.log(hozoVersion());
    return;
  }

  if (cmd === 'repair') {
    if (args[1] !== 'outcomes') throw new Error('repair commands: outcomes [--yes]');
    const apply = args.includes('--yes');
    const frame = loadFrame(framePath);
    const ledger = new Ledger(ledgerPath);
    if (!attentionModelReadiness().ready) {
      console.log(JSON.stringify({ applied: false, candidates: 0, repaired: [], skipped: [], note: ATTN_UNAVAILABLE_REASON }, null, 2));
      return;
    }
    const result = repairLegacyOutcomeAllocations(ledger, frame, { apply });
    console.log(JSON.stringify(result, null, 2));
    if (!apply && result.repaired.length > 0) console.error('dry run only; rerun with --yes to append the repair (the ledger is backed up first)');
    return;
  }

  if (cmd === 'domain') {
    const sub = args[1] ?? 'show';
    const dir = join(attentionDir(), 'frames');
    if (sub === 'show') {
      console.log(activeDomain());
      return;
    }
    if (sub === 'list') {
      const domains = existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.md')).map(n => n.slice(0, -3)).sort() : [];
      const active = activeDomain();
      for (const d of domains) console.log((d === active ? '* ' : '  ') + d);
      return;
    }
    if (sub === 'use') {
      const id = args[2];
      if (!id || !/^[a-z0-9_-]+$/.test(id)) throw new Error('domain use requires a domain id');
      const file = domainFramePath(id);
      if (!existsSync(file)) throw new Error('frame not found: ' + file);
      mkdirSync(dirname(activeDomainPath()), { recursive: true });
      writeFileSync(activeDomainPath(), JSON.stringify({ domain: id, at: new Date().toISOString() }, null, 2), 'utf8');
      const switched = loadFrame(file);
      new Ledger(ledgerPath).append({ kind: 'frame_changed', at: new Date().toISOString(), version: switched.version, reason: 'domain switch to ' + id });
      console.log('domain ' + id);
      return;
    }
    throw new Error('domain commands: show | list | use <id>');
  }

  if (cmd === 'selfuse') {
    const sub = args[1] ?? 'status';
    if (sub === 'start') {
      const state = startSelfUse();
      console.log('self-use started ' + state.startedAt);
      return;
    }
    if (sub === 'status') {
      const state = readSelfUse();
      if (!state) { console.log('self-use not started'); return; }
      console.log(renderSelfUse(selfUseStatus(state, new Ledger(ledgerPath).all())));
      return;
    }
    throw new Error('selfuse commands: start | status');
  }

  if (cmd === 'report') {
    const days = Number(flag('days') ?? 7);
    const frame = loadFrame(framePath);
    const report = buildReport(new Ledger(ledgerPath).all(), frame, Number.isFinite(days) ? days : 7);
    console.log(renderReport(report));
    if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === 'trace' || cmd === 'replay') {
    const id = flag('id');
    if (!id) throw new Error('--id is required');
    const ledger = new Ledger(ledgerPath);
    console.log(renderTrace(id, traceRequest(ledger.all(), id)));
    return;
  }

  if (cmd === 'frame') {
    const frame = loadFrame(framePath);
    console.log('domain=' + frame.domain + ' version=' + frame.version + ' status=' + frame.status);
    console.log('windows=' + frame.windows.length + ' never=' + frame.never.length + ' outOfScope=' + frame.outOfScope.length);
    console.log('reviewDue=' + (frame.reviewDue ?? '-') + ' phase=' + (frame.phase ?? '-'));
    return;
  }

  if (cmd === 'digest') {
    const ledger = new Ledger(ledgerPath);
    const items = allocations(ledger);
    const counts: Record<string, number> = {};
    for (const e of items) {
      const a = e.allocation;
      const key = a.disposition + '/' + a.form;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    console.log('hozo ' + hozoVersion());
    console.log('allocations: ' + items.length);
    for (const [key, n] of Object.entries(counts)) console.log('  ' + key + ': ' + n);
    const metrics = summarize(ledger.all());
    console.log('prepared: ' + metrics.prepared + ' · delivered: ' + metrics.delivered + ' · deferred: ' + metrics.deferred + ' · pending: ' + metrics.pending);
    console.log('surfaced: ' + metrics.surfaced + ' · unacted: ' + metrics.unacted);
    console.log('edited: ' + metrics.edited + '/' + metrics.delivered + ' · median re-entry: ' + (metrics.medianReentryMinutes === null ? 'n/a' : metrics.medianReentryMinutes.toFixed(1) + 'm'));
    try {
      const frame = loadFrame(framePath);
      const spend = computeSpend(ledger.all(), frame, new Date());
      const b = frame.budget ?? {};
      console.log('spend: deep ' + spend.deepUsed + '/' + (b.deepPerDay ?? '∞') + ' · glance ' + spend.glanceUsed + '/' + (b.glancePerDay ?? '∞') + ' · interruptions ' + spend.interruptionsLastHour + '/' + (b.interruptionsPerHour ?? '∞'));
      console.log('buckets: exception ' + spend.byBucket.exception + ' · monitor ' + spend.byBucket.monitor + ' · investment ' + spend.byBucket.investment);
    } catch {
      console.log('spend: frame unavailable');
    }
    if (ledger.warnings.length) console.log('warnings: ' + ledger.warnings.join('; '));
    return;
  }

  if (cmd === 'propose') {
    const id = flag('id');
    if (!id) throw new Error('--id is required');
    const ledger = new Ledger(ledgerPath);
    const prepared = [...ledger.all()].reverse().find((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === id);
    if (!prepared) throw new Error('no prepared draft for ' + id + '; run prepare --id ' + id);
    const result = proposeL2(id, prepared.prepared, flag('kind') ?? 'send_message', {
      to: flag('to'),
      text: flag('text'),
    }, ledger);
    if (result.status !== 'proposed') {
      console.error(result.status + ': ' + result.reason);
      process.exitCode = 1;
      return;
    }
    console.log('token: ' + result.token);
    console.log(result.preview);
    return;
  }

  if (cmd === 'confirm') {
    const token = flag('token');
    if (!token) throw new Error('--token is required');
    const result = confirmL2(token, new Ledger(ledgerPath));
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'executed') process.exitCode = 1;
    return;
  }

  if (cmd === 'resurface') {
    const id = flag('id');
    if (!id) throw new Error('--id is required');
    const ledger = new Ledger(ledgerPath);
    const exists = ledger.all().some(e => e.kind === 'request_received' && e.request.id === id);
    if (!exists) throw new Error('request not found: ' + id);
    ledger.append({ kind: 'resurface', at: new Date().toISOString(), requestId: id });
    console.log('resurfaced: ' + id);
    return;
  }

  if (cmd === 'deny') {
    const token = flag('token');
    if (!token) throw new Error('--token is required');
    const result = denyL2(token, new Ledger(ledgerPath), flag('reason'));
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === 'execute') {
    const id = flag('id');
    if (!id) throw new Error('--id is required');
    const ledger = new Ledger(ledgerPath);
    const events = ledger.all();
    const preparedEvent = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === id);
    if (!preparedEvent) throw new Error('no prepared draft for ' + id + '; run prepare --id ' + id);
    const result = executeDraft(id, preparedEvent.prepared, DEFAULT_ACT_POLICY, ledger);
    if (result.status === 'denied') {
      console.error('denied: ' + result.reason);
      process.exitCode = 1;
      return;
    }
    console.log('executed: ' + result.path);
    return;
  }

  if (cmd === 'disclose') {
    if (!attentionModelReadiness().ready) throw new Error(ATTN_UNAVAILABLE_REASON);
    const id = flag('id');
    if (!id) throw new Error('--id is required');
    const level = flag('level') === 'detail' ? 'detail' : 'summary';
    const ledger = new Ledger(ledgerPath);
    const events = ledger.all();
    const rec = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === id);
    const alloc = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(id));
    if (!rec || !alloc) throw new Error('request not found: ' + id);
    const frame = loadFrame(framePath);
    const prepared = prepareRequest(rec.request, alloc.allocation, frame, level);
    ledger.append({ kind: 'prepared', at: prepared.createdAt, requestId: id, prepared });
    console.log(prepared.content);
    return;
  }
  if (cmd === 'prepare') {
    if (!attentionModelReadiness().ready) throw new Error(ATTN_UNAVAILABLE_REASON);
    const id = flag('id');
    if (!id) throw new Error('--id is required');
    const ledger = new Ledger(ledgerPath);
    const events = ledger.all();
    const requestEvent = events.find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === id);
    const allocationEvent = events.find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(id));
    if (!requestEvent || !allocationEvent) throw new Error('request not found: ' + id);
    const frame = loadFrame(framePath);
    const model = args.includes('--llm') ? judgeModel('prepare') : undefined;
    const prepared = model
      ? await prepareWithModel(requestEvent.request, allocationEvent.allocation, frame, model, attentionModelId('prepare'), ledger)
      : prepareRequest(requestEvent.request, allocationEvent.allocation, frame);
    ledger.append({ kind: 'prepared', at: prepared.createdAt, requestId: id, prepared });
    console.log(prepared.content);
    return;
  }

  if (cmd === 'inbox') {
    const ledger = new Ledger(ledgerPath);
    const events = ledger.all();
    const done = new Set(
      events
        .filter((e): e is Extract<LedgerEvent, { kind: 'acted' | 'delivery' | 'defer' }> => e.kind === 'acted' || e.kind === 'defer' || (e.kind === 'delivery' && !e.windowArrival))
        .map(e => e.requestId),
    );
    for (const e of events) if (e.kind === 'resolution' && e.resolution.status === 'succeeded') done.add(e.resolution.requestId);
    const requestById = new Map<string, AttentionRequest>();
    const preparedById = new Map<string, PreparedAction>();
    const escapesById = new Map<string, any[]>();
    for (const e of events) {
      if (e.kind === 'request_received') requestById.set(e.request.id, e.request);
      if (e.kind === 'prepared') preparedById.set(e.requestId, e.prepared);
      if (e.kind === 'escapes') escapesById.set(e.requestId, e.hits);
    }
    const latestAllocations = new Map<string, Extract<LedgerEvent, { kind: 'allocation' }>['allocation']>();
    for (const e of events) {
      if (e.kind !== 'allocation') continue;
      const id = e.allocation.requestIds[0];
      if (!id) continue;
      const previous = latestAllocations.get(id);
      if (!previous || (e.allocation.revision ?? 0) >= (previous.revision ?? 0)) latestAllocations.set(id, e.allocation);
    }
    const pending = [...latestAllocations.values()].filter(a => a.disposition === 'accept' && !done.has(a.requestIds[0])).map(a => ({ allocation: a }));
    if (args.includes('--json')) {
      console.log(JSON.stringify(pending.map(e => ({
        allocation: e.allocation,
        request: requestById.get(e.allocation.requestIds[0]),
        prepared: preparedById.get(e.allocation.requestIds[0]),
      })), null, 2));
      return;
    }
    for (const e of pending) {
      const a = e.allocation;
      const request = requestById.get(a.requestIds[0]);
      const prepared = preparedById.get(a.requestIds[0]);
      console.log('---');
      if (request) console.log(renderBridge(request, a, { design: '—', escapes: escapesById.get(a.requestIds[0]) ?? [] }));
      console.log('【预备】');
      console.log(prepared?.content ?? '(none)');
    }
    if (pending.length === 0) console.log('(empty)');
    return;
  }

  if (cmd === 'ui') {
    console.warn('[attention] standalone `ui` has no live decision broker: DSH/Claude approval, question and permission buttons cannot resolve. Use `pnpm attention start` or the installed app for real source writeback.');
    const requestedPort = flag('port') ?? process.env.HOZO_UI_PORT ?? '17348';
    const port = Number(requestedPort);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid --port: ' + requestedPort);
    const ui = await startUiServer({ port, ledgerPath, framePath: process.env.HOZO_FRAME ?? (domainFlag ? framePath : undefined) });
    console.log('hozo ui: ' + ui.url);
    return;
  }

  if (cmd === 'daemon' || cmd === 'start') {
    const config = loadDaemonConfig();
    const requestedPort = flag('port') ?? process.env.HOZO_HOOK_PORT ?? '17347';
    const port = Number(requestedPort);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid --port: ' + requestedPort);
    const statePath = hookStatePath();
    mkdirSync(dirname(statePath), { recursive: true });
    let token = randomBytes(24).toString('hex');
    if (existsSync(statePath)) {
      try {
        const prior = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
        if (typeof prior.token === 'string') token = prior.token;
      } catch {}
    }
    const uiPortRaw = flag('ui-port') ?? process.env.HOZO_UI_PORT ?? '17348';
    const uiPort = Number(uiPortRaw);
    if (!Number.isInteger(uiPort) || uiPort < 0 || uiPort > 65535) throw new Error('invalid --ui-port: ' + uiPortRaw);
    const daemon = await startAttentionDaemon({ token, port, framePath: process.env.HOZO_FRAME ?? (domainFlag ? framePath : undefined), ledgerPath, config, uiPort });
    writeFileSync(statePath, JSON.stringify({ token, port: daemon.handle.port, url: daemon.handle.url }, null, 2), 'utf8');
    const userDir = join(homedir(), '.hozo');
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, 'hook.json'), JSON.stringify({
      token,
      port: daemon.handle.port,
      url: daemon.handle.url,
      dsh_url: daemon.handle.url.replace('/hook/claude', '/hook/dsh'),
      dsh_approval_url: daemon.handle.url.replace('/hook/claude', '/hook/dsh/approval'),
      dsh_question_url: daemon.handle.url.replace('/hook/claude', '/hook/dsh/question'),
      ...dshReplyHookUrls(daemon.handle.url),
    }, null, 2), 'utf8');
    syncEnabledClaudeHooks(daemon.handle.url, token);
    if (cmd === 'start' && daemon.ui) {
      console.log('hozo: ' + daemon.ui.url);
      if (!args.includes('--no-open')) openUrl(daemon.ui.url);
    } else {
      console.log('attentiond listening: ' + daemon.handle.url);
      if (daemon.ui) console.log('hozo ui: ' + daemon.ui.url);
    }
    console.log('interval: ' + config.intervalSeconds + 's');
    console.log('excludeCwd: ' + (config.excludeCwd.join(', ') || '(none)'));
    console.log('state: ' + statePath);
    return;
  }

  if (cmd === 'serve') {
    console.warn('[attention] legacy hook-only `serve` does not wire DSH approval/question or Claude PermissionRequest decisions (host prompts stay native). Use `pnpm attention start` or the installed app for real source writeback.');
    ensureFrame(framePath);
    const statePath = hookStatePath();
    mkdirSync(dirname(statePath), { recursive: true });
    let token = randomBytes(24).toString('hex');
    if (existsSync(statePath)) {
      try {
        const prior = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
        if (typeof prior.token === 'string') token = prior.token;
      } catch {}
    }
    const requestedPort = flag('port') ?? process.env.HOZO_HOOK_PORT ?? String(loadHookState()?.port ?? 17347);
    const port = Number(requestedPort);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid --port: ' + requestedPort);
    const handle = await startHookServer({
      token,
      port,
      onClaude: async (payload) => {
        if (!isSourceEnabled('claude')) return;
        const request = normalizeClaudeHook(payload);
        if (!request) return;
        const frame = loadFrame(framePath);
        const ledger = new Ledger(ledgerPath);
        await ingestRequest(request, frame, ledger);
      },
      onDsh: async (payload) => {
        if (!isSourceEnabled('dsh')) return;
        const request = normalizeDshEvent(payload);
        if (!request) return;
        const frame = loadFrame(framePath);
        const ledger = new Ledger(ledgerPath);
        await ingestRequest(request, frame, ledger);
      },
    });
    writeFileSync(statePath, JSON.stringify({ token, port: handle.port, url: handle.url }, null, 2), 'utf8');
    const userDir = join(homedir(), '.hozo');
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, 'hook.json'), JSON.stringify({
      token,
      port: handle.port,
      url: handle.url,
      dsh_url: handle.url.replace('/hook/claude', '/hook/dsh'),
      dsh_approval_url: handle.url.replace('/hook/claude', '/hook/dsh/approval'),
      dsh_question_url: handle.url.replace('/hook/claude', '/hook/dsh/question'),
    }, null, 2), 'utf8');
    syncEnabledClaudeHooks(handle.url, token);
    console.log('hook listening: ' + handle.url);
    console.log('state: ' + statePath);
    console.log('user hook state: ' + join(userDir, 'hook.json'));
    return;
  }

  if (cmd === 'integrations') {
    const action = args[1];
    const target = args[2];
    if (target === 'dsh') {
      if (action === 'install') {
        const result = installDshPlugin({ confirm: args.includes('--yes') });
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (action === 'uninstall') {
        const result = uninstallDshPlugin({ confirm: args.includes('--yes') });
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (action === 'status') {
        console.log(JSON.stringify({ installed: dshPluginInstalled() }, null, 2));
        return;
      }
      throw new Error('usage: integrations <install|uninstall|status> dsh [--yes]');
    }
    if (target !== 'claude') throw new Error('target must be claude or dsh');
    if (action === 'install') {
      const state = loadHookState();
      if (!state) throw new Error('hook server state not found; run: pnpm attention start');
      const result = installClaudeHooks({
        url: state.url,
        token: state.token,
        confirm: args.includes('--yes'),
        dryRun: args.includes('--dry-run'),
      });
      console.log(JSON.stringify({ changed: result.changed, backup: result.backup, diff: result.diff }, null, 2));
      return;
    }
    if (action === 'uninstall') {
      const result = uninstallClaudeHooks({ confirm: args.includes('--yes') });
      console.log(JSON.stringify({ changed: result.changed, removed: result.removed }, null, 2));
      return;
    }
    if (action === 'status') {
      const path = claudeSettingsPath();
      if (!existsSync(path)) {
        console.log('claude settings not found: ' + path);
        return;
      }
      const settings = JSON.parse(readFileSync(path, 'utf8')) as { hooks?: Record<string, Array<{ hooks?: Array<{ url?: string }> }>> };
      let count = 0;
      for (const list of Object.values(settings.hooks ?? {})) {
        for (const entry of list ?? []) {
          for (const hook of entry.hooks ?? []) {
            if (typeof hook.url === 'string' && hook.url.includes('/hook/claude')) count++;
          }
        }
      }
      console.log('settings: ' + path);
      console.log('hozo hooks: ' + count);
      return;
    }
    throw new Error('usage: integrations <install|uninstall|status> claude [--yes] [--dry-run]');
  }

  if (cmd === 'feishu' && args[1] === 'normalize') {
    const file = flag('file');
    const raw = flag('json') ?? (file ? readFileSync(file, 'utf8') : readFileSync(0, 'utf8'));
    const request = normalizeFeishuEvent(JSON.parse(raw));
    console.log(JSON.stringify(request, null, 2));
    return;
  }

  if (cmd === 'sources') {
    if (args[1] === 'add') {
      const id = flag('id');
      const path = flag('path');
      const format = flag('format') ?? 'json_array';
      const key = flag('key');
      if (!id || !path || !key) throw new Error('sources add requires --id --path --key');
      if (format !== 'json_array' && format !== 'jsonl') throw new Error('--format must be json_array or jsonl');
      console.log('source: ' + id);
      console.log('mode: read_only');
      console.log('path: ' + path);
      console.log('adapter: ' + format);
      console.log('key: ' + key);
      if (!args.includes('--yes')) {
        console.log('not added; rerun with --yes to grant read-only consent');
        return;
      }
      addSource({
        id,
        path,
        adapter: format,
        key,
        fields: { summary: flag('summary'), status: flag('status'), kind: flag('kind') },
        backfill: args.includes('--backfill'),
      });
      console.log('added');
      return;
    }

    if (args[1] === 'preview') {
      const id = flag('id');
      if (!id) throw new Error('sources preview requires --id');
      const file = loadSources();
      const src = file.sources[id];
      if (!src?.adapter) throw new Error('source has no adapter: ' + id);
      const path = src.paths[0];
      if (!path) throw new Error('source has no path: ' + id);
      const cfg: GenericConfig = { adapter: src.adapter, key: src.key ?? 'id', fields: src.fields };
      const empty: GenericCursor = { items: {}, lines: {} };
      const result = src.adapter === 'json_array'
        ? readJsonArray(id, path, cfg, empty, { backfill: true })
        : readJsonlSourceFile(id, path, cfg, empty, { backfill: true });
      for (const w of result.warnings) console.error('[preview] ' + w);
      console.log(JSON.stringify(result.requests.slice(0, 3), null, 2));
      return;
    }

    if (args[1] === 'remove') {
      const id = flag('id');
      if (!id) throw new Error('sources remove requires --id');
      console.log('source: ' + id);
      if (!args.includes('--yes')) {
        console.log('not removed; rerun with --yes');
        return;
      }
      removeSource(id, true);
      console.log('removed');
      return;
    }

    const file = loadSources();
    for (const d of detectSources(file)) {
      const cfg = file.sources[d.id];
      console.log(d.id + ' | ' + (d.detected ? 'detected' : 'missing') + ' | ' + (cfg.enabled ? 'enabled' : 'disabled') + ' | ' + d.path + (cfg.consentAt ? ' | consent=' + cfg.consentAt : ''));
    }
    return;
  }

  if (cmd === 'enable') {
    const id = args[1];
    if (!id) throw new Error('usage: enable <codex|claude> --yes');
    const before = loadSources();
    const src = before.sources[id];
    if (!src) throw new Error('unknown source: ' + id);
    console.log('source: ' + id);
    console.log('mode: read_only');
    for (const p of src.paths) console.log('path: ' + p);
    if (!args.includes('--yes')) {
      console.log('not enabled; rerun with --yes to grant read-only consent');
      return;
    }
    enableSource(id, true);
    console.log('enabled; consentAt=' + new Date().toISOString());
    return;
  }

  if (cmd === 'ingest') {
    const file = flag('file');
    const raw = flag('json') ?? (file ? readFileSync(file, 'utf8') : readFileSync(0, 'utf8'));
    const request = JSON.parse(raw) as AttentionRequest;
    const frame = loadFrame(framePath);
    const ledger = new Ledger(ledgerPath);
    const result = await ingestRequest(request, frame, ledger, {
      judge: args.includes('--judge'),
      model: args.includes('--judge') ? judgeModel() : undefined,
      modelId: attentionModelId(),
      prepareModel: args.includes('--llm') ? judgeModel('prepare') : undefined,
      prepareModelId: attentionModelId('prepare'),
    });
    if (result.kind === 'merged') {
      console.log(JSON.stringify({ merged: true, into: result.into, requestId: result.requestId }, null, 2));
      return;
    }
    console.log(JSON.stringify({ request: result.request, allocation: result.allocation, escapes: result.escapes, judge: result.judge }, null, 2));
    console.log('\n' + renderBridge(result.request, result.allocation, {
      design: designLine(),
      nature: flag('nature'),
      authority: flag('authority'),
      prior: flag('prior'),
      escapes: result.escapes,
    }));
    return;
  }

  if (cmd === 'source' && flag('id') === 'claude') {
    const cfg = loadSources();
    const src = cfg.sources.claude;
    if (!src?.enabled) throw new Error('claude source is disabled; run: pnpm attention enable claude --yes');
    const root = src.paths[0];
    if (!root) throw new Error('claude source has no path');
    const frame = loadFrame(framePath);
    const cursor = loadCursor();
    const ledger = new Ledger(ledgerPath);
    const seenIds = new Set(ledger.all()
      .filter((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received')
      .map(e => e.request.id));
    const result = readClaude(root, cursor.claude ?? {}, {
      backfill: args.includes('--backfill'),
      maxRequests: Number(flag('limit') ?? 'Infinity'),
      seenIds,
    });
    for (const warning of result.warnings) console.error('[claude] ' + warning);
    let ingested = 0;
    for (const request of result.requests) {
      const r = await ingestRequest(request, frame, ledger, {
        judge: args.includes('--judge'),
        model: args.includes('--judge') ? judgeModel() : undefined,
        modelId: attentionModelId(),
        prepareModel: args.includes('--llm') ? judgeModel('prepare') : undefined,
        prepareModelId: attentionModelId('prepare'),
      });
      if (r.kind === 'ingested') ingested++;
    }
    cursor.claude = result.cursor;
    saveCursor(cursor);
    console.log(JSON.stringify({ source: 'claude', newEvents: result.requests.length, ingested }, null, 2));
    return;
  }

  if (cmd === 'source' && flag('id') === 'codex') {
    const cfg = loadSources();
    const src = cfg.sources.codex;
    if (!src?.enabled) throw new Error('codex source is disabled; run: pnpm attention enable codex --yes');
    const root = src.paths[0];
    if (!root) throw new Error('codex source has no path');
    const frame = loadFrame(framePath);
    const cursor = loadCursor();
    const result = readCodex(root, cursor.codex ?? {}, { backfill: args.includes('--backfill') });
    for (const warning of result.warnings) console.error('[codex] ' + warning);
    const ledger = new Ledger(ledgerPath);
    let ingested = 0;
    for (const request of result.requests) {
      const r = await ingestRequest(request, frame, ledger, {
        judge: args.includes('--judge'),
        model: args.includes('--judge') ? judgeModel() : undefined,
        modelId: attentionModelId(),
        prepareModel: args.includes('--llm') ? judgeModel('prepare') : undefined,
        prepareModelId: attentionModelId('prepare'),
      });
      if (r.kind === 'ingested') ingested++;
    }
    cursor.codex = result.cursor;
    saveCursor(cursor);
    console.log(JSON.stringify({ source: 'codex', newEvents: result.requests.length, ingested }, null, 2));
    return;
  }

  if (cmd === 'source' && flag('id') && !['codex', 'claude'].includes(String(flag('id')))) {
    const sourceId = String(flag('id'));
    const cfg = loadSources();
    const src = cfg.sources[sourceId];
    if (!src) throw new Error('unknown source: ' + sourceId);
    if (!src.enabled) throw new Error(sourceId + ' source is disabled; run: pnpm attention enable ' + sourceId + ' --yes');
    if (!src.adapter) throw new Error('source has no generic adapter: ' + sourceId);
    const path = src.paths[0];
    if (!path) throw new Error('source has no path: ' + sourceId);
    const frame = loadFrame(framePath);
    const cursor = loadCursor();
    const genericCursor = (cursor[sourceId] as GenericCursor) ?? { items: {}, lines: {} };
    const gcfg: GenericConfig = { adapter: src.adapter, key: src.key ?? 'id', fields: src.fields };
    const result = src.adapter === 'json_array'
      ? readJsonArray(sourceId, path, gcfg, genericCursor, { backfill: args.includes('--backfill') })
      : readJsonlSourceFile(sourceId, path, gcfg, genericCursor, { backfill: args.includes('--backfill') });
    for (const warning of result.warnings) console.error('[' + sourceId + '] ' + warning);
    const ledger = new Ledger(ledgerPath);
    let ingested = 0;
    for (const request of result.requests) {
      const r = await ingestRequest(request, frame, ledger, {
        judge: args.includes('--judge'),
        model: args.includes('--judge') ? judgeModel() : undefined,
        modelId: attentionModelId(),
        prepareModel: args.includes('--llm') ? judgeModel('prepare') : undefined,
        prepareModelId: attentionModelId('prepare'),
      });
      if (r.kind === 'ingested') ingested++;
    }
    cursor[sourceId] = result.cursor;
    saveCursor(cursor);
    console.log(JSON.stringify({ source: sourceId, newEvents: result.requests.length, ingested }, null, 2));
    return;
  }

  if (cmd === 'source') {
    const file = flag('file');
    if (!file) throw new Error('--file is required');
    const frame = loadFrame(framePath);
    const ledger = new Ledger(ledgerPath);
    const { requests, warnings } = readJsonlSource(file);
    for (const warning of warnings) console.error('[source] ' + warning);
    const useJudge = args.includes('--judge');
    const model = useJudge ? judgeModel() : undefined;
    let ingested = 0;
    let merged = 0;
    let failed = 0;
    for (const request of requests) {
      try {
        const result = await ingestRequest(request, frame, ledger, { judge: useJudge, model });
        if (result.kind === 'merged') merged++;
        else ingested++;
      } catch (error) {
        failed++;
        console.error('[source] ' + request.id + ': ' + (error as Error).message);
      }
    }
    console.log(JSON.stringify({ total: requests.length, ingested, merged, failed }, null, 2));
    return;
  }

  if (cmd === 'policy') {
    const lib = loadPolicies(process.env.HOZO_POLICIES ?? policiesPath());
    const ledger = new Ledger(ledgerPath);
    const stats = policyHitStats(ledger.all());
    console.log('library ' + lib.status + ' v' + lib.version + ' · ' + lib.policies.length + ' policies / ' + lib.invariants.length + ' invariants / ' + lib.constitutional.length + ' constitutional');
    for (const p of lib.policies) {
      const hit = stats[p.id];
      console.log(p.id + ' | ' + p.status + ' | hits=' + (hit?.hits ?? 0) + ' | last=' + (hit?.lastHit ?? '-') + ' | ' + p.rule);
    }
    return;
  }

  if (cmd === 'pack') {
    const frame = loadFrame(framePath);
    const goals = parseGoals(frame);
    const id = flag('goal') ?? goals[0]?.id;
    if (!id) throw new Error('frame has no goals');
    const goal = goals.find(g => g.id === id);
    if (!goal) throw new Error('goal not found: ' + id);
    const pack = compilePack(goal, {
      budget: Number(flag('budget') ?? 800),
      since: flag('since') ?? '7 days ago',
    });
    console.log(args.includes('--render') ? renderPack(pack) : JSON.stringify(pack, null, 2));
    return;
  }

  if (cmd === 'rejudge') {
    const id = flag('id');
    if (!id) throw new Error('--id is required');
    if (!attentionModelReadiness().ready) throw new Error(ATTN_UNAVAILABLE_REASON);
    const ledger = new Ledger(ledgerPath);
    const frame = loadFrame(framePath);
    const out = await rejudgeById({
      id, ledger, frame,
      judge: (request) => judgeRequest(judgeModel('judge'), request, frame, attentionModelId('judge'), ledger),
      ...(args.includes('--llm') ? { prepareLlm: (request, allocation) => prepareWithModel(request, allocation, frame, judgeModel('prepare'), attentionModelId('prepare'), ledger) } : {}),
    });
    console.log(JSON.stringify({ id: out.id, judged: out.judged, allocation: out.allocation, prepared: out.prepared }, null, 2));
    return;
  }

  if (cmd === 'judge') {
    if (!attentionModelReadiness().ready) throw new Error(ATTN_UNAVAILABLE_REASON);
    const file = flag('file');
    const raw = flag('json') ?? (file ? readFileSync(file, 'utf8') : readFileSync(0, 'utf8'));
    const request = JSON.parse(raw) as AttentionRequest;
    const frame = loadFrame(framePath);
    const judged = await judgeRequest(judgeModel('judge'), request, frame, attentionModelId('judge'), new Ledger(ledgerPath));
    console.log(JSON.stringify(judged, null, 2));
    return;
  }

  if (cmd === 'bridge') {
    const id = flag('id');
    if (!id) throw new Error('--id is required');
    const frame = loadFrame(framePath);
    const ledger = new Ledger(ledgerPath);
    const events = ledger.all();
    const merged = events.find((e): e is Extract<LedgerEvent, { kind: 'merge' }> => e.kind === 'merge' && e.requestIds.includes(id));
    const targetId = merged?.into ?? id;
    const rec = events.find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === targetId);
    const alloc = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(targetId));
    if (!rec || !alloc) throw new Error('request not found: ' + id);
    const escapesByRequest = new Map<string, any[]>();
    for (const e of events) if (e.kind === 'escapes') escapesByRequest.set(e.requestId, e.hits);
    const marks: string[] = [];
    for (const e of events) {
      if (e.kind === 'acted' || e.kind === 'delivery' || e.kind === 'defer' || e.kind === 'resurface') {
        if (e.requestId === targetId) marks.push(e.kind + '@' + e.at);
      }
    }
    console.log(renderBridge(rec.request, alloc.allocation, {
      design: designLine(),
      reentry: marks.length > 0 ? marks.slice(-2).join(' · ') : undefined,
      nature: flag('nature'),
      authority: flag('authority'),
      prior: flag('prior'),
      escapes: escapesByRequest.get(targetId) ?? [],
    }));
    return;
  }

  if (cmd === 'memory') {
    const sub = args[1] ?? 'list';
    const ledger = new Ledger(ledgerPath);
    const now = new Date();
    const memories = deriveMemories(ledger.all(), now);
    if (sub === 'list') {
      const statusFilter = flag('status');
      const shown = statusFilter === 'active' ? memories.filter(m => m.status === 'active') : memories;
      console.log(JSON.stringify(shown.map(m => ({
        id: m.id, topic: m.topic, status: m.status, scope: m.scope, claim: m.claim,
        supportCount: m.support.filter(ref => !ref.selfExposed).length, contraCount: m.contra.length,
        lastEvidenceAt: m.lastEvidenceAt, expiresAt: m.expiresAt,
        ...(m.acknowledgedAt ? { acknowledgedAt: m.acknowledgedAt } : {}),
        ...(m.retiredAt ? { retiredAt: m.retiredAt } : {}),
      })), null, 2));
      return;
    }
    if (sub === 'show') {
      const id = flag('id') ?? args[2];
      if (!id) throw new Error('memory show requires --id <memoryId>');
      const item = memories.find(m => m.id === id);
      if (!item) throw new Error('memory not found: ' + id);
      console.log(JSON.stringify(item, null, 2));
      return;
    }
    if (sub === 'ack' || sub === 'retire') {
      const id = flag('id') ?? args[2];
      if (!id) throw new Error('memory ' + sub + ' requires --id <memoryId>');
      if (!args.includes('--confirm')) throw new Error('memory ' + sub + ' requires --confirm');
      const item = memories.find(m => m.id === id);
      if (!item) throw new Error('memory not found: ' + id);
      const at = new Date().toISOString();
      ledger.append({ kind: 'memory_feedback', at, memoryId: id, action: sub, by: 'user' });
      console.log(JSON.stringify({ ok: true, id, action: sub, at }));
      return;
    }
    if (sub === 'review') {
      let reviewFrame: ReturnType<typeof loadFrame> | undefined;
      try { reviewFrame = loadFrame(framePath); } catch {}
      const review = reviewMemory(ledger.all(), now, { frame: reviewFrame });
      try { writeMemoryReviewCache(review); } catch {}
      console.log(JSON.stringify(review, null, 2));
      return;
    }
    throw new Error('unknown memory subcommand: ' + sub + ' (list|show|review|ack|retire)');
  }

  if (cmd === 'learning') {
    const sub = args[1] ?? 'list';
    const ledger = new Ledger(ledgerPath);
    const events = ledger.all();
    const inferred = inferActionRegrets(events);
    let learningFrame: ReturnType<typeof loadFrame> | undefined;
    try { learningFrame = loadFrame(framePath); } catch {}
    const proposals = listLearningProposals(events, new Date(), { frame: learningFrame });
    if (sub === 'list') {
      console.log(JSON.stringify({ summary: summarizeLearning(inferred), proposals, useSummary: learningUseSummary(events) }, null, 2));
      return;
    }
    if (sub === 'revoke') {
      const id = flag('id') ?? args[2];
      if (!id) throw new Error('learning revoke requires --id <optimizationId>');
      if (!args.includes('--confirm')) throw new Error('learning revoke requires --confirm');
      ledger.append(learningRevocationEvent(id, { events, now: new Date() }));
      console.log('optimization ' + id + ' revoked');
      return;
    }
    const frame = loadFrame(framePath);
    if (sub === 'apply') {
      const id = flag('id') ?? args[2];
      if (!id) throw new Error('learning apply requires --id <proposalId>');
      if (!args.includes('--confirm')) throw new Error('learning apply requires --confirm');
      const proposal = proposals.find(p => p.id === id);
      if (!proposal) throw new Error('proposal not found: ' + id);
      const applyError = learningApplyError(proposal); if (applyError) throw new Error(applyError);
      const now = new Date();
      const rec = startLearningOptimization(proposal, { events: ledger.all(), frame, now, days: flag('days') ? Number(flag('days')) : undefined });
      for (const event of learningSupersedeEvents(ledger.all(), proposal, now)) ledger.append(event);
      ledger.append(learningAppliedEvent(rec, proposal, now));
      console.log('optimization ' + rec.id + ' baseline · ' + formatSnapshot(rec.before));
      return;
    }
    if (sub === 'verify') {
      const id = flag('id');
      if (!id) throw new Error('learning verify requires --id');
      const rec = verifyLearningOptimization(id, { events: ledger.all(), frame });
      console.log('optimization ' + rec.id + ' verified · ' + rec.rule + ' → ' + rec.change);
      console.log('before · ' + formatSnapshot(rec.before));
      if (rec.after && rec.delta) { console.log('after  · ' + formatSnapshot(rec.after)); console.log('delta  · ' + formatDelta(rec.delta)); }
      else console.log('after  · fixed evaluation window verified (no rolling snapshot)');
      return;
    }
    throw new Error('unknown learning subcommand: ' + sub + ' (list|apply|verify|revoke)');
  }

  if (cmd === 'optimize') {
    const sub = args[1] ?? 'list';
    if (sub === 'list') {
      const list = listOptimizations();
      if (!list.length) console.log('no optimizations');
      for (const rec of list) console.log(rec.id + ' · ' + rec.status + ' · ' + rec.rule + ' → ' + rec.change + (rec.after ? ' · after ' + formatSnapshot(rec.after) : ''));
      return;
    }
    const ledger = new Ledger(ledgerPath);
    const frame = loadFrame(framePath);
    if (sub === 'start') {
      const rule = flag('rule');
      const change = flag('change');
      if (!rule || !change) throw new Error('optimize start requires --rule and --change');
      const rec = startOptimization({ events: ledger.all(), frame, rule, change, note: flag('note'), days: flag('days') ? Number(flag('days')) : 7 });
      console.log('optimization ' + rec.id + ' baseline · ' + formatSnapshot(rec.before));
      console.log('rule: ' + rec.rule + ' → ' + rec.change);
      return;
    }
    if (sub === 'verify') {
      const id = flag('id');
      if (!id) throw new Error('optimize verify requires --id');
      if (flag('days')) throw new Error('optimize verify uses the baseline days; remove --days');
      const rec = readOptimization(id).rule.startsWith('learning:') ? verifyLearningOptimization(id, { events: ledger.all(), frame }) : verifyOptimization(id, { events: ledger.all(), frame });
      console.log('optimization ' + rec.id + ' verified · ' + rec.rule + ' → ' + rec.change);
      console.log('before · ' + formatSnapshot(rec.before));
      if (rec.after && rec.delta) { console.log('after  · ' + formatSnapshot(rec.after)); console.log('delta  · ' + formatDelta(rec.delta)); }
      else console.log('after  · fixed evaluation window verified (no rolling snapshot)');
      return;
    }
    throw new Error('unknown optimize subcommand: ' + sub + ' (start|verify|list)');
  }

  if (cmd === 'regret') {
    throw new Error('manual regret enum is retired; inferred signals are read via GET /api/learning');
  }

  if (cmd === 'act' || cmd === 'defer') {
    const id = flag('id');
    if (!id) throw new Error('--id is required');
    const ledger = new Ledger(ledgerPath);
    const at = new Date().toISOString();
    if (cmd === 'act') {
      const events = ledger.all();
      const allocation = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(id));
      const preparedEvent = [...events].reverse().find((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === id);
      const form = (flag('form') ?? defaultActForm(allocation?.allocation)) as Form;
      if (!isDeliveryForm(form)) throw new Error('invalid form: ' + form);
      const frame = loadFrame(framePath);
      const alreadyDelivered = events.some(e => e.kind === 'delivery' && e.requestId === id);
      const check = canDeliver(ledger.all(), frame, form, new Date(), allocation?.allocation.bucket);
      const override = args.includes('--override');
      if (!alreadyDelivered && !check.ok && !override) {
        ledger.append({ kind: 'delivery_blocked', at, requestId: id, form, reason: check.reason ?? 'budget', spend: check.spend });
        console.error('delivery blocked: ' + (check.reason ?? 'budget'));
        console.error('rerun with --override to spend explicitly');
        process.exit(3);
      }
      const overrideValue = alreadyDelivered ? override : override || !check.ok;
      if (!alreadyDelivered) ledger.append({ kind: 'delivery', at, requestId: id, form, edited: args.includes('--edited'), override: overrideValue, pack: preparedEvent?.prepared.pack });
      ledger.append({ kind: 'acted', at, requestId: id, form, edited: args.includes('--edited'), override: overrideValue, pack: preparedEvent?.prepared.pack });
    } else {
      ledger.append({ kind: 'defer', at, requestId: id, reason: flag('reason'), until: flag('until') });
    }
    console.log(cmd + ' ' + id);
    return;
  }

  console.error('unknown command: ' + cmd + ' (frame|inbox|digest|ingest|act|defer|trace|report|selfuse|domain)');
  process.exit(1);
}

function openUrl(url: string): void {
  const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const commandArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, commandArgs, { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {
    // opening a browser is best-effort
  }
}

main().catch((error) => {
  if (error instanceof FrameError) {
    console.error('[frame] ' + error.message);
    process.exit(2);
  }
  console.error(error);
  process.exit(1);
});
