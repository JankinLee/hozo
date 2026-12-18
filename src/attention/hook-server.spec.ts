import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startHookServer } from './hook-server.js';

test('accepts authenticated hook and rejects bad token', async () => {
  const received: unknown[] = [];
  const dsh: unknown[] = [];
  const handle = await startHookServer({
    token: 'tok',
    onClaude: payload => { received.push(payload); },
    onDsh: payload => { dsh.push(payload); },
  });
  try {
    const ok = await fetch(handle.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ hook_event_name: 'Stop', session_id: 's1' }),
    });
    assert.equal(ok.status, 200);
    assert.equal(received.length, 1);

    const bad = await fetch(handle.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer nope' },
      body: JSON.stringify({ hook_event_name: 'Stop' }),
    });
    assert.equal(bad.status, 401);

    const dshRes = await fetch('http://127.0.0.1:' + handle.port + '/hook/dsh', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ kind: 'turn_end', session_id: 's1' }),
    });
    assert.equal(dshRes.status, 200);
    assert.equal(dsh.length, 1);

    const health = await fetch('http://127.0.0.1:' + handle.port + '/health');
    assert.equal(health.status, 200);
  } finally {
    await handle.close();
  }
});
