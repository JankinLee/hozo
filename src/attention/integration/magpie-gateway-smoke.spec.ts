import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const SMOKE = resolve('scripts', 'magpie-gateway-smoke.mjs');
const KEY = 'magpie-test-key';

type SmokeRun = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

function runSmoke(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 30000): Promise<SmokeRun> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, ['--import', 'tsx', SMOKE, ...args], {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch {} }, timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolveRun({ code, stdout, stderr, timedOut }); });
  });
}

async function startFakeMagpie() {
  const requests: Array<{ method?: string; url?: string; authorization?: string; body?: any }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const entry: { method?: string; url?: string; authorization?: string; body?: any } = { method: req.method, url: req.url, authorization: req.headers.authorization };
      if (raw) { try { entry.body = JSON.parse(raw); } catch { entry.body = raw; } }
      requests.push(entry);
      const send = (status: number, body: unknown) => {
        const text = JSON.stringify(body);
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
        res.end(text);
      };
      if (req.method === 'GET' && req.url === '/api/hello') { send(200, { name: 'magpie', version: '0.1.0-test' }); return; }
      if (req.method === 'GET' && req.url === '/v1/models') {
        if (req.headers.authorization !== 'Bearer ' + KEY) { send(401, { error: 'unauthorized' }); return; }
        send(200, { object: 'list', data: [{ id: 'deepseek/deepseek-flash', object: 'model' }] }); return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        if (req.headers.authorization !== 'Bearer ' + KEY) { send(401, { error: 'unauthorized' }); return; }
        send(200, {
          id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: 'deepseek/deepseek-flash',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        }); return;
      }
      send(404, { error: 'not found' });
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => server.listen(0, '127.0.0.1', () => resolveListen()).once('error', rejectListen));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake Magpie did not bind a TCP port');
  return {
    baseURL: 'http://127.0.0.1:' + address.port + '/v1',
    requests,
    close: () => new Promise<void>((resolveClose, rejectClose) => server.close((err) => err ? rejectClose(err) : resolveClose())),
  };
}

function writeSmokeConfig(dir: string, baseURL: string): string {
  const file = join(dir, 'hozo.config.json');
  writeFileSync(file, JSON.stringify({
    model: { provider: 'deepseek', name: 'deepseek/deepseek-flash', baseURL, apiKey: KEY },
  }), 'utf8');
  return file;
}

function isolatedEnv(dir: string): NodeJS.ProcessEnv {
  return { ...process.env, HOZO_HOME: dir, HOZO_ATTENTION_DIR: dir, HOZO_CONFIG: '', NO_COLOR: '1' };
}

test('Magpie smoke: default mode checks config, hello and models only, sends no generation request and leaks no key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-magpie-smoke-'));
  const fake = await startFakeMagpie();
  try {
    const configPath = writeSmokeConfig(dir, fake.baseURL);
    const run = await runSmoke(['--config', configPath], isolatedEnv(dir));
    assert.equal(run.timedOut, false);
    assert.equal(run.code, 0, 'stderr=' + run.stderr.slice(-1200));
    const out = JSON.parse(run.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.mode, 'read_only');
    assert.deepEqual(out.gateway.hello, [{ name: 'magpie', version: '0.1.0-test' }]);
    assert.equal(out.stages.judge.provider, 'deepseek');
    assert.equal(out.stages.judge.model, 'deepseek/deepseek-flash');
    assert.equal(out.stages.judge.keyPresent, true);
    assert.equal(out.stages.judge.modelListed, true);
    assert.equal(out.stages.prepare.modelListed, true);
    assert.equal(out.liveCalls.length, 0);
    assert.equal(fake.requests.filter(r => r.method === 'GET' && r.url === '/api/hello').length, 1);
    assert.equal(fake.requests.filter(r => r.method === 'GET' && r.url === '/v1/models').length, 1, 'identical stages are deduped');
    assert.equal(fake.requests.some(r => r.method === 'POST'), false, 'default smoke must not send /chat/completions');
    const modelsRequest = fake.requests.find(r => r.url === '/v1/models');
    assert.equal(modelsRequest?.authorization, 'Bearer ' + KEY);
    assert.equal(run.stdout.includes(KEY), false, 'key must not appear in stdout');
    assert.equal(run.stderr.includes(KEY), false, 'key must not appear in stderr');
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Magpie smoke: --live uses Hozo model layer for judge and prepare with no retries and no fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-magpie-smoke-live-'));
  const fake = await startFakeMagpie();
  try {
    const configPath = writeSmokeConfig(dir, fake.baseURL);
    const env = { ...isolatedEnv(dir), HOZO_CONFIG: configPath };
    const run = await runSmoke(['--live'], env);
    assert.equal(run.timedOut, false);
    assert.equal(run.code, 0, 'stderr=' + run.stderr.slice(-1500));
    const out = JSON.parse(run.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.mode, 'live');
    assert.deepEqual(out.liveCalls.map((c: any) => c.stage), ['judge', 'prepare']);
    for (const call of out.liveCalls) {
      assert.equal(call.model, 'deepseek/deepseek-flash');
      assert.equal(call.provider, 'deepseek');
      assert.ok(call.sample.includes('OK'), 'fake gateway sample was returned');
      assert.equal(typeof call.latencyMs, 'number');
    }
    const posts = fake.requests.filter(r => r.method === 'POST' && r.url === '/v1/chat/completions');
    assert.equal(posts.length, 2);
    for (const post of posts) {
      assert.equal(post.authorization, 'Bearer ' + KEY);
      assert.equal(post.body.model, 'deepseek/deepseek-flash');
      assert.equal(Array.isArray(post.body.messages), true);
    }
    assert.equal(run.stdout.includes(KEY), false, 'key must not appear in stdout');
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Magpie smoke: non-loopback gateway is refused before any network request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-magpie-smoke-remote-'));
  try {
    const configPath = writeSmokeConfig(dir, 'https://api.deepseek.com/v1');
    const run = await runSmoke(['--config', configPath], isolatedEnv(dir));
    assert.equal(run.timedOut, false);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /loopback Magpie gateway/);
    assert.equal(run.stdout.trim(), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
