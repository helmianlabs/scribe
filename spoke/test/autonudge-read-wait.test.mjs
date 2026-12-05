// A knock that went through is never re-sent with the same envelope; retries
// only wait for the Scribe read receipt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserWakeAdapter } from '../src/autonudge/wake-adapters.mjs';
import { WAKE_CAPABILITY } from '../hands-mcp/src/shared/wake-protocol.mjs';

function wake(over = {}) {
  return { capability: WAKE_CAPABILITY, seatId: 'claude.ai', tenantId: 'troy', from: 'paul', messageId: 2495, threadId: 2495, correlationId: 'corr_x', envelopeId: 'wake_x', ...over };
}

test('after a knock, a retry checks the read receipt without sending the envelope to Guard again', async () => {
  const sends = [];
  let read = false;
  const adapter = createBrowserWakeAdapter({
    sendWakeToExtension: async (p) => { sends.push(p.envelopeId); return { ok: true, tabId: 4 }; },
    verifyReadState: async (q) => ({ read, messageId: q.messageId, seatId: q.seatId, correlationId: q.correlationId }),
  });
  const first = await adapter.wake(wake(), { correlationId: 'corr_x' });
  assert.equal(first.ok, false);
  assert.equal(first.reason, 'read-not-confirmed');
  assert.equal(first.retryable, true);
  read = true;
  const second = await adapter.wake(wake(), { correlationId: 'corr_x' });
  assert.equal(second.ok, true);
  assert.equal(second.messageRead, true);
  assert.deepEqual(sends, ['wake_x'], 'Guard got the envelope exactly once');
});

test('Guard replay-rejected (knock already taken, e.g. after a runner restart) goes to the read check', async () => {
  const adapter = createBrowserWakeAdapter({
    sendWakeToExtension: async () => ({ ok: false, reason: 'replay-rejected' }),
    verifyReadState: async (q) => ({ read: true, messageId: q.messageId, seatId: q.seatId, correlationId: q.correlationId }),
  });
  const r = await adapter.wake(wake({ envelopeId: 'wake_y' }), { correlationId: 'corr_x' });
  assert.equal(r.ok, true);
  assert.equal(r.messageRead, true);
});

test('a deferred knock (tab-unavailable) is still sent again on retry', async () => {
  const sends = [];
  const adapter = createBrowserWakeAdapter({
    sendWakeToExtension: async (p) => { sends.push(p.envelopeId); return { ok: false, reason: 'tab-unavailable' }; },
    verifyReadState: async () => ({ read: false }),
  });
  await adapter.wake(wake({ envelopeId: 'wake_z' }), {});
  const r = await adapter.wake(wake({ envelopeId: 'wake_z' }), {});
  assert.equal(r.reason, 'tab-unavailable');
  assert.equal(sends.length, 2);
});
