import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CODEX_COMMAND_APPROVAL_METHOD,
  CODEX_FILE_CHANGE_APPROVAL_METHOD,
  normalizeCodexApprovalRequest,
} from './codex-app-server.js';
import {
  codexApprovalAttentionRequest,
  codexApprovalPreview,
  codexApprovalRequestId,
} from './codex-approval.js';

function commandEvent(overrides: Record<string, unknown> = {}) {
  const event = normalizeCodexApprovalRequest(CODEX_COMMAND_APPROVAL_METHOD, {
    threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', startedAtMs: 1000,
    command: 'echo hello', cwd: 'F:/work', reason: 'needs to run a command',
    approvalId: 'appr-1', kind: 'command', availableDecisions: ['accept', 'acceptWithExecpolicyAmendment', 'cancel'],
    ...overrides,
  }, 7);
  assert.ok(event);
  return event!;
}

test('codex approval request id is stable from businessKey and changes with approvalId/kind', () => {
  const a = commandEvent();
  const b = commandEvent();
  assert.equal(a.businessId, b.businessId);
  assert.equal(codexApprovalRequestId(a), codexApprovalRequestId(b));
  assert.match(codexApprovalRequestId(a), /^codex:approval:[0-9a-f]{32}$/);
  const retry = commandEvent({ approvalId: 'appr-2' });
  assert.notEqual(codexApprovalRequestId(a), codexApprovalRequestId(retry), 'a retry with a new approvalId is a new local request');
  const noIdKindA = commandEvent({ approvalId: undefined, kind: 'command' });
  const noIdKindB = commandEvent({ approvalId: undefined, kind: 'command' });
  assert.equal(codexApprovalRequestId(noIdKindA), codexApprovalRequestId(noIdKindB));
})

test('codex approval attention request: decide/priority 2/noMerge, safe sourceRef and bounded preview only', () => {
  const event = commandEvent();
  const request = codexApprovalAttentionRequest(event, 5000);
  assert.equal(request.id, codexApprovalRequestId(event));
  assert.equal(request.source, 'codex');
  assert.equal(request.class, 'decide');
  assert.equal(request.kind, 'decision');
  assert.equal(request.priority, 2);
  assert.equal(request.noMerge, true);
  assert.equal(request.provenance, 'agent_request');
  assert.equal(request.evidenceText, undefined, 'raw command/diff is never copied to evidenceText');
  assert.equal(request.summary, codexApprovalPreview(event));
  assert.ok(request.summary.length <= 400);
  assert.match(request.summary, /^Codex 请求批准执行命令/);
  assert.match(request.summary, /echo hello/);
  assert.match(request.summary, /needs to run a command/);
  assert.equal(request.sourceRef?.approvalRequestId, event.businessId);
  assert.equal(request.sourceRef?.codexApprovalMethod, CODEX_COMMAND_APPROVAL_METHOD);
  assert.equal(request.sourceRef?.threadId, 'thread-1');
  assert.equal(request.sourceRef?.turnId, 'turn-1');
  assert.equal(request.sourceRef?.itemId, 'item-1');
  assert.equal(request.sourceRef?.approvalId, 'appr-1');
  assert.deepEqual(request.sourceRef?.safeDecisions, ['accept', 'decline', 'cancel']);
  assert.equal(JSON.stringify(request).includes('acceptForSession'), false);
  assert.equal(JSON.stringify(request).includes('echo hello'), true, 'the visible preview may contain a short command');
  assert.equal(JSON.stringify(request).includes('F:/work'), false, 'cwd is not placed in summary/evidence/sourceRef');
})

test('long command and secret tail never enter summary/evidence/serialized request beyond the 400-char preview', () => {
  const tail = 'SENSITIVE_TAIL_MUST_NOT_BE_STORED_9f3c';
  const longCommand = 'echo ' + 'a'.repeat(600) + ' ' + tail;
  const event = commandEvent({ command: longCommand, reason: 'r'.repeat(300) });
  const request = codexApprovalAttentionRequest(event, 5000);
  assert.ok(request.summary.length <= 400);
  assert.equal(request.summary.endsWith('…'), true);
  assert.equal(request.evidenceText, undefined);
  const serialized = JSON.stringify(request);
  assert.equal(serialized.includes(tail), false, 'tail beyond the preview is not persisted');
  assert.equal(serialized.includes('a'.repeat(500)), false, 'no unbounded command copy');
  const preview = codexApprovalPreview(event);
  assert.ok(preview.length <= 400);
  assert.equal(preview.includes(tail), false);
})

test('file change preview lists bounded paths and never copies the diff', () => {
  const changeDiff = 'SECRET_DIFF_BODY_' + 'x'.repeat(600);
  const event = normalizeCodexApprovalRequest(CODEX_FILE_CHANGE_APPROVAL_METHOD, {
    threadId: 'thread-2', turnId: 'turn-2', itemId: 'item-2', startedAtMs: 1000, reason: 'edit files',
  }, 8, {
    fileChanges: [
      { path: 'src/a.ts', kind: { type: 'update' }, diff: changeDiff },
      { path: 'src/b.ts', kind: { type: 'add' }, diff: 'diff-b' },
      { path: 'src/c.ts', kind: { type: 'update' }, diff: 'diff-c' },
      { path: 'src/d.ts', kind: { type: 'update' }, diff: 'diff-d' },
    ],
  });
  assert.ok(event);
  const request = codexApprovalAttentionRequest(event!, 5000);
  assert.equal(request.sourceRef?.codexApprovalMethod, CODEX_FILE_CHANGE_APPROVAL_METHOD);
  assert.equal(request.sourceRef?.approvalId, '', 'fileChange approvals use the method preview, not a command kind');
  assert.match(request.summary, /^Codex 请求批准文件变更/);
  assert.match(request.summary, /src\/a\.ts/);
  assert.match(request.summary, /等 4 个文件/);
  assert.equal(JSON.stringify(request).includes(changeDiff), false, 'full diff never enters the request/ledger snapshot');
  assert.equal(JSON.stringify(request).includes('diff-b'), false);
  assert.equal(request.evidenceText, undefined);
})
