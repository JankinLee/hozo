#!/usr/bin/env node
/**
 * Controlled Magpie gateway smoke for Hozo's Judge/Prepare model configuration.
 *
 * Default (no --live): read Hozo's resolved stage config, check loopback Magpie,
 * GET /api/hello and GET /v1/models, and verify each configured model is listed.
 * --live: additionally make one tiny generateText call per stage via Hozo's real model layer.
 * No fallback, no retry, no key output, no config writes or live data changes.
 *
 * Run: pnpm smoke:magpie [-- --live] [--config <hozo.config.json>]
 */
import { resolve } from 'node:path';

const argv = process.argv.slice(2);
const LIVE = argv.includes('--live');
function flag(name) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}
const configArg = flag('config');
if (configArg) process.env.HOZO_CONFIG = resolve(configArg);

const originalLog = console.log;
function quietly(fn) {
  console.log = () => {};
  try { return fn(); } finally { console.log = originalLog; }
}

const secrets = [];
function redact(text) {
  let out = String(text);
  for (const secret of secrets) if (secret) out = out.split(secret).join('[redacted]');
  return out;
}
function fail(message) {
  console.error('MAGPIE_SMOKE_FAILED: ' + redact(message).slice(0, 900));
  process.exit(1);
}

function isLoopback(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function summarizeHello(value) {
  if (!value || typeof value !== 'object') return { raw: String(value).slice(0, 200) };
  const out = {};
  for (const key of ['name', 'magpie', 'version']) {
    if (typeof value[key] === 'string' || typeof value[key] === 'number') out[key] = String(value[key]).slice(0, 120);
  }
  if (Object.keys(out).length === 0) out.raw = JSON.stringify(value).slice(0, 200);
  return out;
}

async function requestJson(url, init, label) {
  let response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(6000) });
  } catch (error) {
    throw new Error(label + ' request failed: ' + String(error && error.message ? error.message : error).slice(0, 300));
  }
  const text = await response.text();
  if (!response.ok) throw new Error(label + ' failed: HTTP ' + response.status + ' ' + text.slice(0, 300));
  try { return JSON.parse(text); }
  catch { throw new Error(label + ' returned non-JSON body: ' + text.slice(0, 200)); }
}

async function main() {
  const [{ loadConfig }, model, { generateText }] = await Promise.all([
    import('../src/config/loader.ts'),
    import('../src/model.ts'),
    import('ai'),
  ]);
  const cfg = quietly(() => loadConfig());
  const stageNames = ['judge', 'prepare'];
  const stages = {};
  const issues = [];
  for (const stage of stageNames) {
    const stageCfg = model.resolveAttentionStageConfig(cfg, stage);
    const key = model.resolveApiKey(stageCfg);
    if (key) secrets.push(key);
    const provider = String(stageCfg.provider ?? '');
    const name = String(stageCfg.name ?? '');
    const baseURL = String(stageCfg.baseURL ?? '').replace(/\/+$/, '');
    if (!['deepseek', 'openai', 'custom'].includes(provider)) issues.push(stage + ': provider must be deepseek/openai/custom for Magpie smoke (got ' + provider + ')');
    if (!name.includes('/')) issues.push(stage + ': model must be the full Magpie model id (provider/model), got ' + JSON.stringify(name));
    if (!baseURL) issues.push(stage + ': baseURL is required');
    if (!key) issues.push(stage + ': API key is missing (set apiKey or provider env key)');
    let parsed;
    try { parsed = new URL(baseURL); } catch { issues.push(stage + ': baseURL is not a valid URL'); }
    if (parsed) {
      if (parsed.protocol !== 'http:') issues.push(stage + ': baseURL must use http (local Magpie gateway)');
      if (!isLoopback(parsed.hostname)) issues.push(stage + ': baseURL must point to a loopback Magpie gateway, got host ' + parsed.hostname);
    }
    stages[stage] = { provider, model: name, baseURL, key };
  }
  if (issues.length) throw new Error(issues.join('; '));

  // Read-only gateway checks, deduped by baseURL+key (the key is never printed).
  const modelsChecked = new Map();
  const helloChecked = new Map();
  for (const stage of stageNames) {
    const s = stages[stage];
    const origin = new URL(s.baseURL).origin;
    if (!helloChecked.has(origin)) {
      const hello = await requestJson(origin + '/api/hello', { method: 'GET' }, 'GET /api/hello');
      helloChecked.set(origin, summarizeHello(hello));
    }
    const cacheKey = s.baseURL + '|' + s.key;
    if (!modelsChecked.has(cacheKey)) {
      const list = await requestJson(s.baseURL + '/models', {
        method: 'GET',
        headers: { authorization: 'Bearer ' + s.key },
      }, 'GET /v1/models');
      if (!list || !Array.isArray(list.data)) throw new Error('GET /v1/models did not return an OpenAI-compatible data array');
      modelsChecked.set(cacheKey, new Set(list.data.map((item) => String(item && item.id ? item.id : ''))));
    }
    s.modelListed = modelsChecked.get(cacheKey).has(s.model);
    if (!s.modelListed) throw new Error(stage + ': configured model ' + s.model + ' is not listed by GET /v1/models (no fallback allowed)');
  }

  const report = {
    ok: true,
    mode: LIVE ? 'live' : 'read_only',
    gateway: { hello: [...helloChecked.values()] },
    stages: {},
    liveCalls: [],
  };
  for (const stage of stageNames) {
    const s = stages[stage];
    report.stages[stage] = { provider: s.provider, model: s.model, baseURL: s.baseURL, keyPresent: true, modelListed: s.modelListed };
  }

  if (!LIVE) {
    report.note = 'Read-only checks passed. No generation request was sent. Rerun with --live to make one tiny real Hozo model call per stage (consumes Magpie/upstream quota); do not use a real model call without explicit opt-in.';
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  for (const stage of stageNames) {
    const s = stages[stage];
    const hozoModel = quietly(() => model.createAttentionModel(stage));
    if (!hozoModel) throw new Error(stage + ': Hozo model layer could not create a model');
    const providerOptions = quietly(() => model.attentionStageProviderOptions(stage));
    const started = Date.now();
    const result = await generateText({
      model: hozoModel,
      prompt: '只回复 OK',
      ...(Object.keys(providerOptions).length ? { providerOptions } : {}),
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(20000),
    });
    const sample = String(result.text ?? '').trim().slice(0, 80);
    if (!sample) throw new Error(stage + ': live model call returned empty text');
    report.liveCalls.push({ stage, model: s.model, provider: s.provider, latencyMs: Date.now() - started, sample, providerOptionsApplied: Object.keys(providerOptions).length > 0 });
  }
  report.note = 'Live checks passed via Hozo\'s resolved model layer with no retries and no fallback. This is a controlled model call, not a full daemon/source/receipt acceptance.';
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => fail(error && error.message ? error.message : String(error)));
