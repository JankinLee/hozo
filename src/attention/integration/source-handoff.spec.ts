import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { ingestRequest } from '../application/ingest.js';
import { surfacePayload } from '../transport/ui.js';
import { normalizeClaudeHook } from '../adapters/integrations/claude.js';
import { normalizeDshEvent } from '../adapters/integrations/dsh.js';
import type { Frame, AttentionRequest } from '../core/types.js';

test('one Hozo surface receives attention from Claude, DSH and AgentOS', async () => {
  const frame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], budget: { deepPerDay: 5, glancePerDay: 5, interruptionsPerHour: 5 }, priorityRules: [], raw: {}, autonomy: { level: 2 } };
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-source-')), 'l.jsonl'));
  const fromClaude = normalizeClaudeHook({ hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'rm -rf x' } });
  const fromDsh = normalizeDshEvent({ kind: 'turn_end', session_id: 's2', turn: 1, reason: { kind: 'blocked' }, text: 'need input' });
  const fromAgentOS: AttentionRequest = { id: 'agentos-1', source: 'agentos', summary: 'AgentOS 协作请求：确认明天的评审会时间', class: 'decide', priority: 2 };
  for (const r of [fromClaude, fromDsh, fromAgentOS]) { if (!r) throw new Error('normalizer returned null'); await ingestRequest(r as AttentionRequest, frame, ledger); }
  const surface = surfacePayload(ledger, frame, new Date());
  const focus = surface.groups.find(g => g.id === 'focus')?.items ?? [];
  assert.deepEqual(new Set(focus.map(i => i.request?.source)), new Set(['claude', 'dsh', 'agentos']));
  assert.equal(focus.length, 3);
});
