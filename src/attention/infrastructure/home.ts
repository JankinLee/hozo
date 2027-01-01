import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Attention data root.
 *
 * Precedence:
 * 1. HOZO_ATTENTION_DIR — explicit override (the Electron shell passes this)
 * 2. HOZO_HOME/attention — portable data root
 * 3. ./attention — repo/dev layout; keeps existing data where it is
 */
export function attentionDir(): string {
  const explicit = process.env.HOZO_ATTENTION_DIR;
  if (explicit) return resolve(explicit);
  const home = process.env.HOZO_HOME;
  if (home) return join(resolve(home), 'attention');
  return resolve('attention');
}

export function domainFramePath(domain: string): string {
  return join(attentionDir(), 'frames', domain + '.md');
}

export function activeDomainPath(): string {
  return join(stateDir(), 'active-domain.json');
}

export function sourcesStatusPath(): string {
  return join(stateDir(), 'sources-status.json');
}

export function selfUsePath(): string {
  return join(stateDir(), 'selfuse.json');
}

export function tracesDir(): string {
  return join(stateDir(), 'traces');
}

export function usagePath(): string {
  return join(stateDir(), 'usage', 'usage.jsonl');
}

export function activeDomain(): string {
  if (process.env.HOZO_DOMAIN) return process.env.HOZO_DOMAIN;
  try {
    const raw = JSON.parse(readFileSync(activeDomainPath(), 'utf8')) as { domain?: string };
    if (typeof raw.domain === 'string' && raw.domain.length > 0) return raw.domain;
  } catch {}
  return 'work';
}

export function framePath(): string {
  return process.env.HOZO_FRAME ?? domainFramePath(activeDomain());
}

export function ledgerPath(): string {
  return process.env.HOZO_LEDGER ?? join(attentionDir(), 'ledger.jsonl');
}

export function workspaceDir(): string {
  return join(attentionDir(), 'workspace');
}

export function stateDir(): string {
  return join(workspaceDir(), 'state');
}

export function hookStatePath(): string {
  return join(stateDir(), 'hook.json');
}

export function sourcesStatePath(): string {
  return join(stateDir(), 'sources.json');
}

export function heartbeatPath(): string {
  return join(stateDir(), 'daemon.json');
}

export function frictionFeedPath(): string {
  return join(stateDir(), 'friction-feed.json');
}

export function frictionOutboxDir(): string {
  return join(workspaceDir(), 'outbox', 'friction-cards');
}

export function dozingCatOutboxDir(): string {
  return join(workspaceDir(), 'outbox', 'dozing-cat');
}

export function automationCandidatesDir(): string {
  return join(workspaceDir(), 'outbox', 'automation-candidates');
}

export function hookRetryPath(): string {
  return join(stateDir(), 'hook-retry.jsonl');
}

export function sourcesPath(): string {
  return join(attentionDir(), 'sources.yaml');
}

export function policiesPath(): string {
  return join(attentionDir(), 'policies.yaml');
}

export function daemonConfigPath(): string {
  return join(attentionDir(), 'daemon.yaml');
}
