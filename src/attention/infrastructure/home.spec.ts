import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { activeDomain, attentionDir, framePath, ledgerPath, policiesPath, sourcesPath, tracesDir, usagePath, workspaceDir } from './home.js';

const KEYS = ['HOZO_ATTENTION_DIR', 'HOZO_HOME', 'HOZO_FRAME', 'HOZO_LEDGER', 'HOZO_DOMAIN'] as const;

function snapshot(): Record<string, string | undefined> {
  return Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
}

function restore(saved: Record<string, string | undefined>): void {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

test('attentionDir precedence: HOZO_ATTENTION_DIR > HOZO_HOME > ./attention', () => {
  const saved = snapshot();
  try {
    delete process.env.HOZO_FRAME;
    delete process.env.HOZO_LEDGER;
    delete process.env.HOZO_ATTENTION_DIR;
    delete process.env.HOZO_HOME;
    assert.equal(attentionDir(), resolve('attention'));

    process.env.HOZO_HOME = 'tmp-home';
    assert.equal(attentionDir(), join(resolve('tmp-home'), 'attention'));

    process.env.HOZO_ATTENTION_DIR = 'tmp-attention';
    assert.equal(attentionDir(), resolve('tmp-attention'));
    assert.equal(framePath(), join(resolve('tmp-attention'), 'frames', 'work.md'));
    assert.equal(ledgerPath(), join(resolve('tmp-attention'), 'ledger.jsonl'));
    assert.equal(policiesPath(), join(resolve('tmp-attention'), 'policies.yaml'));
    assert.equal(sourcesPath(), join(resolve('tmp-attention'), 'sources.yaml'));
    assert.equal(workspaceDir(), join(resolve('tmp-attention'), 'workspace'));
    assert.equal(tracesDir(), join(resolve('tmp-attention'), 'workspace', 'state', 'traces'));
    assert.equal(usagePath(), join(resolve('tmp-attention'), 'workspace', 'state', 'usage', 'usage.jsonl'));
  } finally {
    restore(saved);
  }
});

test('activeDomain honors HOZO_DOMAIN and frame path', () => {
  const saved = snapshot();
  try {
    const dir = mkdtempSync(join(tmpdir(), 'hozo-home-'));
    process.env.HOZO_ATTENTION_DIR = dir;
    delete process.env.HOZO_FRAME;
    delete process.env.HOZO_DOMAIN;
    assert.equal(activeDomain(), 'work');
    process.env.HOZO_DOMAIN = 'personal';
    assert.equal(activeDomain(), 'personal');
    assert.equal(framePath(), join(dir, 'frames', 'personal.md'));
  } finally {
    restore(saved);
  }
});

