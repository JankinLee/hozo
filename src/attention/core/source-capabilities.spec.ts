import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SOURCE_CAPABILITY_EVIDENCE_LEVELS,
  SOURCE_CAPABILITY_MANIFEST,
  SOURCE_CAPABILITY_NAMES,
  SOURCE_CAPABILITY_SOURCES,
  SOURCE_CAPABILITY_SUPPORTS,
  SOURCE_LIMIT_CODES,
  SOURCE_REQUIREMENT_CODES,
  sourceCapabilitiesFor,
  sourceCapabilityFor,
  sourceCapabilityLimitNote,
  sourceCapabilityRequirementNote,
} from './source-capabilities.js';

test('source capability manifest covers claude/codex/dsh and all five capabilities in stable order', () => {
  assert.deepEqual(SOURCE_CAPABILITY_SOURCES, ['claude', 'codex', 'dsh']);
  assert.deepEqual(SOURCE_CAPABILITY_NAMES, ['observe', 'approval', 'question', 'reply', 'receipt']);
  assert.deepEqual(SOURCE_CAPABILITY_MANIFEST.map(entry => entry.source), [...SOURCE_CAPABILITY_SOURCES]);
  for (const entry of SOURCE_CAPABILITY_MANIFEST) {
    assert.deepEqual(entry.capabilities.map(cell => cell.capability), [...SOURCE_CAPABILITY_NAMES], entry.source + ' lists all five capabilities in order');
    assert.ok(entry.label.length > 0);
    for (const cell of entry.capabilities) {
      assert.ok((SOURCE_CAPABILITY_SUPPORTS as readonly string[]).includes(cell.support), entry.source + '.' + cell.capability + ' support');
      assert.ok((SOURCE_CAPABILITY_EVIDENCE_LEVELS as readonly string[]).includes(cell.evidence.level));
      assert.ok(cell.evidence.note.length > 0);
      assert.equal(typeof sourceCapabilityLimitNote, 'function');
      for (const req of cell.requirements) {
        assert.ok((SOURCE_REQUIREMENT_CODES as readonly string[]).includes(req.code));
        assert.equal(req.note, sourceCapabilityRequirementNote(req.code));
        assert.ok(req.note.length > 0);
      }
      for (const limit of cell.limits) {
        assert.ok((SOURCE_LIMIT_CODES as readonly string[]).includes(limit.code));
        assert.equal(limit.note, sourceCapabilityLimitNote(limit.code));
        assert.ok(limit.note.length > 0);
      }
      if (cell.support === 'unsupported') {
        assert.deepEqual(cell.requirements, [], 'unsupported capabilities declare no setup requirements');
        assert.equal(cell.evidence.level, 'none', 'unsupported capabilities never claim source evidence');
      }
    }
  }
});

test('source capability query helpers handle known and unknown sources/capabilities', () => {
  for (const source of SOURCE_CAPABILITY_SOURCES) {
    for (const capability of SOURCE_CAPABILITY_NAMES) {
      const found = sourceCapabilityFor(source, capability);
      assert.ok(found, source + '.' + capability + ' exists');
      assert.equal(found!.capability, capability);
      assert.ok(sourceCapabilitiesFor(source)!.includes(found!));
    }
  }
  assert.equal(sourceCapabilitiesFor('unknown'), undefined);
  assert.equal(sourceCapabilitiesFor('feishu'), undefined);
  assert.equal(sourceCapabilityFor('unknown', 'observe'), undefined);
  assert.equal(sourceCapabilityFor('claude', 'teleport'), undefined);
  assert.equal(sourceCapabilityFor('codex', 'approval')!.support, 'partial');
});

test('source capability manifest is deeply immutable', () => {
  assert.ok(Object.isFrozen(SOURCE_CAPABILITY_MANIFEST));
  assert.ok(Object.isFrozen(SOURCE_CAPABILITY_MANIFEST[0]));
  assert.ok(Object.isFrozen(SOURCE_CAPABILITY_MANIFEST[0].capabilities));
  const cell = SOURCE_CAPABILITY_MANIFEST[0].capabilities[0];
  assert.ok(Object.isFrozen(cell));
  assert.ok(Object.isFrozen(cell.requirements));
  assert.ok(Object.isFrozen(cell.evidence));
  assert.ok(Object.isFrozen(cell.limits));
  assert.throws(() => { (SOURCE_CAPABILITY_MANIFEST as any).push({}); }, TypeError);
  assert.throws(() => { (cell as any).support = 'unsupported'; }, TypeError);
  assert.throws(() => { (cell.limits as any).push({}); }, TypeError);
  assert.throws(() => { (cell.evidence as any).level = 'none'; }, TypeError);
  assert.equal(sourceCapabilityFor('claude', 'observe')!.support, 'supported', 'failed mutation attempts did not change the manifest');
});

test('current capability facts: Claude observe/approval/question/reply supported, receipt partial', () => {
  assert.equal(sourceCapabilityFor('claude', 'observe')!.support, 'supported');
  assert.equal(sourceCapabilityFor('claude', 'approval')!.support, 'supported');
  assert.equal(sourceCapabilityFor('claude', 'question')!.support, 'supported');
  assert.equal(sourceCapabilityFor('claude', 'reply')!.support, 'supported');
  assert.equal(sourceCapabilityFor('claude', 'receipt')!.support, 'partial');
  const observe = sourceCapabilityFor('claude', 'observe')!;
  assert.deepEqual(observe.requirements.map(r => r.code), ['source-enabled', 'claude-transcript-or-hooks']);
  assert.equal(observe.evidence.level, 'source-event');
  assert.match(observe.evidence.note, /Static evidence type when available/);
  assert.match(observe.evidence.note, /Not a claim that an event or receipt has already been received/);
  assert.ok(observe.limits.some(l => l.code === 'transcript-readonly-polling'));
  const approval = sourceCapabilityFor('claude', 'approval')!;
  assert.deepEqual(approval.requirements.map(r => r.code), ['source-enabled', 'claude-hooks']);
  assert.equal(approval.evidence.level, 'hook-response');
  for (const code of ['claude-permission-request-only', 'claude-permission-native-fallback', 'claude-permission-no-source-ack']) {
    assert.ok(approval.limits.some(l => l.code === code), 'approval limit ' + code);
  }
  const question = sourceCapabilityFor('claude', 'question')!;
  assert.deepEqual(question.requirements.map(r => r.code), ['source-enabled', 'claude-question-hooks']);
  assert.equal(question.evidence.level, 'tool-executed');
  assert.match(question.evidence.note, /Static evidence type when Claude question hooks are available/);
  assert.match(question.evidence.note, /tool_response\.answers equals the answers Hozo returned/);
  assert.match(question.evidence.note, /not an explicit approval acknowledgement, model adoption of the answers, or proof the task was completed/);
  assert.match(question.evidence.note, /Not a claim that a receipt currently exists/);
  for (const code of ['claude-question-host-permission-mode', 'claude-question-no-subagents', 'claude-question-native-fallback', 'claude-question-tool-executed-only']) {
    assert.ok(question.limits.some(l => l.code === code), 'question limit ' + code);
  }
  assert.match(sourceCapabilityRequirementNote('claude-question-hooks'), /BOTH PreToolUse and PostToolUse/);
  assert.match(sourceCapabilityRequirementNote('claude-question-hooks'), /matcher is exactly AskUserQuestion/);
  assert.match(sourceCapabilityLimitNote('claude-question-host-permission-mode'), /non-interactive -p runs/);
  assert.match(sourceCapabilityLimitNote('claude-question-host-permission-mode'), /permission host/);
  assert.match(sourceCapabilityLimitNote('claude-question-host-permission-mode'), /does not change Claude launch arguments/);
  assert.match(sourceCapabilityLimitNote('claude-question-no-subagents'), /subagents/);
  assert.match(sourceCapabilityLimitNote('claude-question-native-fallback'), /native permission\/question flow/);
  assert.match(sourceCapabilityLimitNote('claude-question-tool-executed-only'), /not an explicit approval acknowledgement, model adoption/);
  const reply = sourceCapabilityFor('claude', 'reply')!;
  assert.deepEqual(reply.requirements.map(r => r.code), ['source-enabled', 'claude-transcript-or-hooks', 'claude-cli']);
  assert.equal(reply.evidence.level, 'validated-run');
  for (const code of ['claude-reply-stop-only', 'claude-reply-session-validated', 'turn-or-run-ended-not-delivery']) {
    assert.ok(reply.limits.some(l => l.code === code), 'reply limit ' + code);
  }
  const receipt = sourceCapabilityFor('claude', 'receipt')!;
  assert.deepEqual(receipt.requirements.map(r => r.code), ['source-enabled', 'claude-transcript-or-hooks', 'claude-cli']);
  assert.equal(receipt.evidence.level, 'validated-run');
  for (const code of ['claude-receipt-validated-run-only', 'claude-permission-no-source-ack', 'turn-or-run-ended-not-delivery']) {
    assert.ok(receipt.limits.some(l => l.code === code), 'receipt limit ' + code);
  }
});

test('current capability facts: Codex observe supported, approval/question/reply partial (attach-only), receipt unsupported', () => {
  assert.equal(sourceCapabilityFor('codex', 'observe')!.support, 'supported');
  assert.deepEqual(sourceCapabilityFor('codex', 'observe')!.requirements.map(r => r.code), ['source-enabled', 'codex-transcript']);
  assert.equal(sourceCapabilityFor('codex', 'observe')!.evidence.level, 'source-event');
  assert.ok(sourceCapabilityFor('codex', 'observe')!.limits.some(l => l.code === 'codex-turn-end-events-only'));
  const approval = sourceCapabilityFor('codex', 'approval')!;
  assert.equal(approval.support, 'partial');
  assert.deepEqual(approval.requirements.map(r => r.code), ['source-enabled', 'codex-app-server-control-socket', 'codex-app-server-attached']);
  assert.equal(approval.evidence.level, 'item-outcome');
  assert.match(approval.evidence.note, /serverRequest\/resolved alone is never this evidence/);
  assert.match(approval.evidence.note, /not task completion, delivery or verification/);
  for (const code of ['codex-experimental-api-declared', 'codex-approval-command-file-change-only', 'codex-approval-attach-only', 'codex-approval-first-responder-wins', 'codex-approval-resolved-not-success', 'codex-approval-item-outcome-not-delivery']) {
    assert.ok(approval.limits.some(l => l.code === code), 'approval limit ' + code);
  }
  assert.match(sourceCapabilityRequirementNote('codex-app-server-control-socket'), /never starts, stops or restarts/);
  assert.match(sourceCapabilityRequirementNote('codex-app-server-attached'), /socket presence or a transcript path never satisfies/);
  const question = sourceCapabilityFor('codex', 'question')!;
  assert.equal(question.support, 'partial');
  assert.deepEqual(question.requirements.map(r => r.code), ['source-enabled', 'codex-app-server-control-socket', 'codex-app-server-attached']);
  assert.equal(question.evidence.level, 'request-resolved');
  assert.match(question.evidence.note, /no item\/completed for item\/tool\/requestUserInput/);
  assert.match(question.evidence.note, /does not prove the answers were adopted or consumed/);
  for (const code of ['codex-experimental-api-declared', 'codex-question-mode-unsupported', 'codex-question-attach-only', 'codex-question-first-responder-wins', 'codex-question-secret-not-claimed', 'codex-question-single-answer', 'codex-question-no-adoption-proof']) {
    assert.ok(question.limits.some(l => l.code === code), 'question limit ' + code);
  }
  assert.match(sourceCapabilityLimitNote('codex-experimental-api-declared'), /experimentalApi:true/);
  assert.match(sourceCapabilityLimitNote('codex-question-mode-unsupported'), /Plan mode/);
  assert.match(sourceCapabilityLimitNote('codex-question-mode-unsupported'), /Default mode/);
  assert.match(sourceCapabilityLimitNote('codex-question-mode-unsupported'), /default_mode_request_user_input/);
  assert.match(sourceCapabilityLimitNote('codex-question-mode-unsupported'), /never changes Codex config/);
  assert.match(sourceCapabilityLimitNote('codex-question-secret-not-claimed'), /isSecret:true/);
  assert.match(sourceCapabilityLimitNote('codex-question-secret-not-claimed'), /fails closed/);
  assert.match(sourceCapabilityLimitNote('codex-question-single-answer'), /isOther:true/);
  assert.match(sourceCapabilityLimitNote('codex-question-no-adoption-proof'), /no item\/completed/);
  assert.match(sourceCapabilityLimitNote('codex-question-no-adoption-proof'), /does not prove the host consumed or adopted/);
  const reply = sourceCapabilityFor('codex', 'reply')!;
  assert.equal(reply.support, 'partial');
  assert.deepEqual(reply.requirements.map(r => r.code), ['source-enabled', 'codex-app-server-control-socket', 'codex-app-server-attached']);
  assert.equal(reply.evidence.level, 'turn-outcome');
  assert.match(reply.evidence.note, /does not prove the reply was adopted/);
  assert.match(reply.evidence.note, /not a claim that a turn-outcome receipt currently exists/i);
  for (const code of ['codex-reply-transcript-turn-end-only', 'codex-reply-existing-thread-only', 'codex-reply-explicit-user-action', 'codex-reply-idle-check-not-atomic', 'codex-reply-no-auto-retry', 'codex-reply-text-immutable', 'codex-reply-unconfirmed-on-uncertainty', 'codex-reply-turn-outcome-not-delivery']) {
    assert.ok(reply.limits.some(l => l.code === code), 'reply limit ' + code);
  }
  assert.match(sourceCapabilityLimitNote('codex-reply-idle-check-not-atomic'), /merges input into the active turn/);
  assert.match(sourceCapabilityLimitNote('codex-reply-idle-check-not-atomic'), /never steers or queues/);
  assert.match(sourceCapabilityLimitNote('codex-reply-no-auto-retry'), /same replyId and text/);
  assert.match(sourceCapabilityLimitNote('codex-reply-existing-thread-only'), /never calls thread\/start/);
  assert.match(sourceCapabilityLimitNote('codex-reply-turn-outcome-not-delivery'), /not verified task delivery/);
  const receipt = sourceCapabilityFor('codex', 'receipt')!;
  assert.equal(receipt.support, 'unsupported');
  assert.equal(receipt.evidence.level, 'none');
  assert.deepEqual(receipt.requirements, []);
  assert.ok(receipt.limits.some(l => l.code === 'no-source-receipt'));
  assert.match(receipt.evidence.note, /static specification only/);
});

test('current capability facts: DSH observe/approval/question/reply/receipt supported with plugin requirements and receipt limits', () => {
  const base = ['source-enabled', 'dsh-plugin-installed', 'dsh-plugin-registered'];
  const expectedRequirements: Record<string, string[]> = {
    observe: base,
    approval: [...base, 'dsh-approvals-opt-in'],
    question: [...base, 'dsh-questions-opt-in'],
    reply: [...base, 'dsh-replies-opt-in'],
    receipt: [...base, 'dsh-receipt-channel-opt-in'],
  };
  for (const capability of SOURCE_CAPABILITY_NAMES) {
    const cell = sourceCapabilityFor('dsh', capability)!;
    assert.equal(cell.support, 'supported', capability);
    assert.deepEqual(cell.requirements.map(r => r.code), expectedRequirements[capability], capability);
  }
  // The receipt requirement is one OR requirement, not three mandatory flags.
  assert.equal(sourceCapabilityFor('dsh', 'receipt')!.requirements.some(r => r.code === 'dsh-approvals-opt-in'), false);
  assert.equal(sourceCapabilityFor('dsh', 'receipt')!.requirements.some(r => r.code === 'dsh-questions-opt-in'), false);
  assert.equal(sourceCapabilityFor('dsh', 'receipt')!.requirements.some(r => r.code === 'dsh-replies-opt-in'), false);
  const receiptNote = sourceCapabilityRequirementNote('dsh-receipt-channel-opt-in');
  assert.match(receiptNote, /at least one of approvals \/ questions \/ replies/);
  assert.match(receiptNote, /this is an OR, not three separate requirements/);
  for (const code of ['dsh-approvals-opt-in', 'dsh-questions-opt-in', 'dsh-replies-opt-in'] as const) {
    assert.match(sourceCapabilityRequirementNote(code), /defaults to false/);
    assert.match(sourceCapabilityRequirementNote(code), /installation never enables it/);
  }
  assert.equal(sourceCapabilityFor('dsh', 'observe')!.evidence.level, 'source-event');
  assert.ok(sourceCapabilityFor('dsh', 'observe')!.limits.some(l => l.code === 'dsh-plugin-events-only'));
  assert.ok(sourceCapabilityFor('dsh', 'observe')!.limits.some(l => l.code === 'turn-or-run-ended-not-delivery'));
  assert.equal(sourceCapabilityFor('dsh', 'approval')!.evidence.level, 'source-ack');
  assert.ok(sourceCapabilityFor('dsh', 'approval')!.limits.some(l => l.code === 'ack-not-delivery'));
  assert.ok(sourceCapabilityFor('dsh', 'approval')!.limits.some(l => l.code === 'dsh-native-fallback-on-timeout'));
  assert.ok(sourceCapabilityFor('dsh', 'approval')!.limits.some(l => l.code === 'dsh-unavailable-fallback-unverified'));
  assert.equal(sourceCapabilityFor('dsh', 'question')!.evidence.level, 'source-ack');
  assert.ok(sourceCapabilityFor('dsh', 'question')!.limits.some(l => l.code === 'dsh-plan-review-native'));
  assert.ok(sourceCapabilityFor('dsh', 'question')!.limits.some(l => l.code === 'dsh-question-blocking-only'));
  assert.ok(sourceCapabilityFor('dsh', 'question')!.limits.some(l => l.code === 'dsh-unavailable-fallback-unverified'));
  assert.equal(sourceCapabilityFor('dsh', 'reply')!.evidence.level, 'turn-end');
  assert.ok(sourceCapabilityFor('dsh', 'reply')!.limits.some(l => l.code === 'dsh-accepted-not-complete'));
  assert.ok(sourceCapabilityFor('dsh', 'reply')!.limits.some(l => l.code === 'dsh-reply-turn-end-correlated'));
  assert.ok(sourceCapabilityFor('dsh', 'reply')!.limits.some(l => l.code === 'turn-or-run-ended-not-delivery'));
  assert.equal(sourceCapabilityFor('dsh', 'receipt')!.evidence.level, 'source-ack-or-turn-end');
  assert.match(sourceCapabilityFor('dsh', 'receipt')!.evidence.note, /source plugin ack/);
  assert.match(sourceCapabilityFor('dsh', 'receipt')!.evidence.note, /correlated turn-end/);
  assert.match(sourceCapabilityFor('dsh', 'receipt')!.evidence.note, /depends on the enabled DSH channel/);
  assert.ok(sourceCapabilityFor('dsh', 'receipt')!.limits.some(l => l.code === 'ack-not-delivery'));
  assert.ok(sourceCapabilityFor('dsh', 'receipt')!.limits.some(l => l.code === 'turn-or-run-ended-not-delivery'));
});
