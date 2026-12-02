// Isolated verification tests for:
// 1. Native IPC secure discovery (DPAPI-protected session handoff file, zero env vars,
//    rejects TCP/malformed/tampered, end-to-end Native Host <-> Named Pipe correlation + close)
// 2. Outbound SSE event subscription (GET /wake/v1/events), idle zero model calls,
//    recipient isolation, dedupe, and automatic fallback to long-poll only when SSE unsupported.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildLocalIpcPath,
  createLocalIpcServer,
  defaultIpcSessionFile,
  getCurrentWindowsIdentity,
  readIpcSessionFile,
  removeIpcSessionFile,
  writeIpcSessionFile,
} from '../src/autonudge/local-ipc.mjs';
import {
  createNativeMessageDecoder,
  encodeNativeMessage,
  resolveNativeHostIpcConfig,
  runNativeHost,
} from '../bin/autonudge-native-host.mjs';
import { createIpcBrowserWakeBridge, parseMcpToolJson } from '../bin/autonudge-spoke.mjs';
import {
  createDeviceRegistry,
  defaultOsSecretProtector,
  enrollDeviceIdentity,
  loadDeviceIdentity,
} from '../src/autonudge/device-identity.mjs';
import { createWakeRelay, createRelaySigningKey } from '../hands-mcp/src/wake-relay.mjs';
import { createOutboundWakeClient } from '../src/autonudge/outbound-client.mjs';
import { createAutoNudgeEngine } from '../src/autonudge/engine.mjs';
import { createDurableWakeStore } from '../src/autonudge/durable-store.mjs';
import { createWakeAuditChain } from '../src/autonudge/audit-chain.mjs';
import { defaultEnterprisePolicy } from '../src/autonudge/guard-policy.mjs';

test('Native IPC secure discovery: OS DPAPI handoff, zero env vars, tamper rejection, and Native Host round-trip + close', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spoke-ipc-disc-'));
  const sessionFile = defaultIpcSessionFile(dir);
  const winId = getCurrentWindowsIdentity();
  const ipcPath = buildLocalIpcPath({
    sessionId: winId.sessionId,
    ownerId: `${winId.sid || winId.username}-${process.pid}-${Date.now()}`,
    name: 'helmian-disc-test',
  });

  let bridge;
  const server = createLocalIpcServer({
    ipcPath,
    expectedOwnerSid: winId.sid,
    expectedSessionId: winId.sessionId,
    onMessage: async (msg) => {
      if (msg?.type === 'helmian:spoke-wake-receipt') {
        return { ok: true, matched: bridge.handleIpcReceipt(msg) };
      }
      return { ok: true, echo: msg?.type || null };
    },
  });

  try {
    const started = await server.start();
    const protector = defaultOsSecretProtector();
    await writeIpcSessionFile({
      sessionFile,
      ipcPath: started.ipcPath,
      sessionSecret: started.sessionSecret,
      protector,
    });

    // Plaintext secret MUST NOT appear on disk when Windows DPAPI is active
    const onDisk = await (await import('node:fs/promises')).readFile(sessionFile, 'utf8');
    if (process.platform === 'win32') {
      assert.ok(!onDisk.includes(started.sessionSecret), 'session secret must be DPAPI-encrypted on disk');
    }

    // Auto-discovery works with ZERO env vars
    const discovered = await resolveNativeHostIpcConfig({
      ipcPath: undefined,
      sessionSecret: undefined,
      sessionFile,
      protector,
    });
    assert.equal(discovered.source, 'session-file');
    assert.equal(discovered.ipcPath, started.ipcPath);
    assert.equal(discovered.sessionSecret, started.sessionSecret);

    // Rejects TCP port / malformed handoff file fail-closed
    const badTcpFile = join(dir, 'bad-tcp.json');
    await writeFile(badTcpFile, JSON.stringify({
      version: 1,
      ipcPath: 'http://127.0.0.1:9999',
      protectedSecretB64: Buffer.from('x'.repeat(32)).toString('base64'),
    }));
    await assert.rejects(() => readIpcSessionFile({ sessionFile: badTcpFile, protector }), /forbidden|named pipe/i);

    const badVerFile = join(dir, 'bad-ver.json');
    await writeFile(badVerFile, JSON.stringify({
      version: 99,
      ipcPath: started.ipcPath,
      protectedSecretB64: Buffer.from('x'.repeat(32)).toString('base64'),
    }));
    await assert.rejects(() => readIpcSessionFile({ sessionFile: badVerFile, protector }), /malformed/i);

    // Full Native Host <-> Named Pipe <-> BrowserWakeBridge correlated receipt round-trip
    bridge = createIpcBrowserWakeBridge({ ipcServer: server, timeoutMs: 3000 });
    const fakeStdin = new PassThrough();
    const fakeStdout = new PassThrough();
    const receivedFromHost = [];
    const decodeOut = createNativeMessageDecoder((m) => receivedFromHost.push(m));
    fakeStdout.on('data', decodeOut);

    let closedNotified = false;
    const conn = await runNativeHost({
      ipcPath: undefined,
      sessionSecret: undefined,
      sessionFile,
      protector,
      input: fakeStdin,
      output: fakeStdout,
      onClose: () => { closedNotified = true; },
    });

    const wakePromise = bridge.dispatchBrowserWake({
      type: 'helmian:spoke-wake',
      envelopeId: 'wake_corr_1',
      envelope: { payload: 'abc', signature: 'def', keyId: 'k1' },
    });

    // Wait for pushed wake to reach Native Host stdout
    for (let i = 0; i < 40 && receivedFromHost.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(receivedFromHost.length, 1);
    assert.equal(receivedFromHost[0].type, 'helmian:spoke-wake');
    assert.equal(receivedFromHost[0].id, 'wake_corr_1');

    // Simulate Guard sending receipt back with `id` (which local-ipc request() would otherwise clobber)
    fakeStdin.write(encodeNativeMessage({
      type: 'helmian:spoke-wake-receipt',
      id: receivedFromHost[0].id,
      ok: true,
      outcome: 'sent',
      seatId: 'claude.ai',
      messageId: 77,
    }));

    const settled = await wakePromise;
    assert.equal(settled.ok, true);
    assert.equal(settled.outcome, 'sent');
    assert.equal(settled.seatId, 'claude.ai');
    assert.equal(settled.messageId, 77);

    // Stopping Spoke server closes pipe and notifies Native Host onClose (no zombie host)
    await server.stop();
    for (let i = 0; i < 40 && !closedNotified; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(closedNotified, true, 'Native Host must observe pipe close so Chrome can reconnect');
    conn.close();
    await removeIpcSessionFile(sessionFile);
  } finally {
    try { await server.stop(); } catch {}
    await rm(dir, { recursive: true, force: true });
  }
});

test('Outbound SSE event subscription: zero periodic polling, idle zero model calls, recipient isolation, and dedupe', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spoke-sse-'));
  const protector = {
    scheme: 'test-xor',
    protect: (buf) => Buffer.from(buf.map((b) => b ^ 0x3c)),
    unprotect: (buf) => Buffer.from(buf.map((b) => b ^ 0x3c)),
    restrictPath: () => {},
  };

  const registry = createDeviceRegistry();
  const pub = await enrollDeviceIdentity({ tenantId: 'tenant-acme', deviceId: 'pc-1', storePath: join(dir, 'dev.json'), protector });
  await registry.enroll(pub);
  const identity = await loadDeviceIdentity({ storePath: join(dir, 'dev.json'), protector });

  const signingKey = createRelaySigningKey();
  const relay = createWakeRelay({ signingKey, deviceRegistry: registry, pollWaitMs: 500, heartbeatMs: 0 });

  const requestPaths = [];
  const httpServer = http.createServer((req, res) => {
    requestPaths.push(`${req.method} ${new URL(req.url, 'http://localhost').pathname}`);
    relay.handleRequest(req, res).then((handled) => {
      if (!handled) { res.writeHead(404); res.end(); }
    });
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const port = httpServer.address().port;

  const adapterCalls = [];
  const store = createDurableWakeStore({ path: join(dir, 'wake-state.json') });
  const audit = createWakeAuditChain({ file: join(dir, 'wake-audit.jsonl') });
  const policy = {
    ...defaultEnterprisePolicy(),
    enabled: true,
    allowedSeats: ['claude.ai', 'chatgpt'],
    seats: { 'claude.ai': { enabled: true }, chatgpt: { enabled: true } },
    providers: { ...defaultEnterprisePolicy().providers, browser: { enabled: true } },
  };

  let client;
  const engine = createAutoNudgeEngine({
    tenantId: 'tenant-acme',
    deviceId: 'pc-1',
    relayPublicKeyX: signingKey.publicKeyX,
    relayKeyId: signingKey.keyId,
    policy,
    store,
    audit,
    adapters: [{
      id: 'test-browser',
      provider: 'browser',
      checkHealth: async () => ({ ok: true }),
      wake: async (claims) => {
        adapterCalls.push({ seatId: claims.seatId, messageId: claims.messageId });
        return { ok: true, messageRead: true, replySent: true };
      },
    }],
    onAck: async (ack) => client.sendAck(ack),
  });

  client = createOutboundWakeClient({
    relayUrl: `http://127.0.0.1:${port}`,
    allowInsecureLocalTest: true,
    deviceIdentity: identity,
    getCursors: () => store.getAllCursors(),
    getPendingAcks: () => store.listPendingAcks(),
    onAckConfirmed: async (envelopeId, ack) => engine.confirmAck(ack || envelopeId),
    onWakeEnvelope: (env) => engine.handleWakeEnvelope(env),
  });

  try {
    client.start();
    // Wait for persistent SSE subscription to open
    for (let i = 0; i < 40 && relay.subscriberCount('tenant-acme', 'pc-1') < 1; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(relay.subscriberCount('tenant-acme', 'pc-1'), 1);
    assert.equal(client.status().transport, 'sse');

    // Sit idle: ZERO model/adapter calls and ZERO /wake/v1/poll requests
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(adapterCalls.length, 0, 'idle period must trigger ZERO model/adapter calls');
    assert.deepEqual(requestPaths, ['GET /wake/v1/events'], 'must hold single SSE subscription, not periodic polling');

    // Enqueue event for another tenant -> ZERO calls on this Spoke
    relay.enqueueScribeEvent({ tenantId: 'tenant-other', deviceId: 'pc-1', seatId: 'claude.ai', provider: 'browser', messageId: 999 });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(adapterCalls.length, 0, 'other tenant events must be isolated');

    // Enqueue event for claude.ai -> pushed immediately over SSE, wakes ONLY claude.ai, ACKs relay
    relay.enqueueScribeEvent({ tenantId: 'tenant-acme', deviceId: 'pc-1', seatId: 'claude.ai', provider: 'browser', messageId: 501, threadId: 501 });
    for (let i = 0; i < 40 && adapterCalls.length < 1; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(adapterCalls, [{ seatId: 'claude.ai', messageId: 501 }]);
    assert.equal(adapterCalls.filter((c) => c.seatId === 'chatgpt').length, 0, 'recipient isolation: chatgpt must not wake');

    for (let i = 0; i < 40 && relay.pendingCount('tenant-acme', 'pc-1') > 0; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(relay.pendingCount('tenant-acme', 'pc-1'), 0, 'wake must be ACKed on relay after verified read');

    // Duplicate enqueue for same (claude.ai, 501) -> ZERO duplicate model calls
    relay.enqueueScribeEvent({ tenantId: 'tenant-acme', deviceId: 'pc-1', seatId: 'claude.ai', provider: 'browser', messageId: 501, threadId: 501 });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(adapterCalls.length, 1, 'dedupe must prevent second wake for same messageId');
    assert.equal(requestPaths.filter((p) => p === 'POST /wake/v1/poll').length, 0, 'no periodic polling requests when SSE is live');
  } finally {
    client.stop();
    relay.closeAllSubscribers();
    httpServer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Outbound client falls back cleanly to long-poll when legacy relay returns 404 for /wake/v1/events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spoke-sse-fb-'));
  const protector = {
    scheme: 'test-xor',
    protect: (buf) => Buffer.from(buf.map((b) => b ^ 0x11)),
    unprotect: (buf) => Buffer.from(buf.map((b) => b ^ 0x11)),
    restrictPath: () => {},
  };
  const pub = await enrollDeviceIdentity({ tenantId: 't1', deviceId: 'd1', storePath: join(dir, 'dev.json'), protector });
  void pub;
  const identity = await loadDeviceIdentity({ storePath: join(dir, 'dev.json'), protector });

  const calls = [];
  const client = createOutboundWakeClient({
    relayUrl: 'https://legacy-relay.example.test',
    deviceIdentity: identity,
    onWakeEnvelope: async () => {},
    fetchImpl: async (url) => {
      const p = new URL(url).pathname;
      calls.push(p);
      if (p === '/wake/v1/events') {
        return { ok: false, status: 404, headers: new Headers() };
      }
      if (p === '/wake/v1/poll') {
        client.stop();
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), async json() { return { envelopes: [] }; } };
      }
      return { ok: true, status: 200, headers: new Headers(), async json() { return {}; } };
    },
  });

  try {
    client.start();
    for (let i = 0; i < 40 && !calls.includes('/wake/v1/poll'); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(calls, ['/wake/v1/events', '/wake/v1/poll']);
    assert.equal(client.status().transport, 'long-poll');
  } finally {
    client.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseMcpToolJson strips leading SCRIBE MAILBOX alert banners cleanly', () => {
  const parsed = parseMcpToolJson(
    '===== SCRIBE MAILBOX =====\nMail waiting for antigravity: 2 unread.\n===== /SCRIBE MAILBOX =====\n\n{"receipts":[{"agent":"chatgpt","kind":"read"}]}',
  );
  assert.deepEqual(parsed, { receipts: [{ agent: 'chatgpt', kind: 'read' }] });
});
