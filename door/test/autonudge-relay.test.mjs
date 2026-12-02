// Isolated verification tests for:
// 1. Least-privilege read scope in door/src/catalog.mjs (memory.read vs memory.write)
// 2. Event-driven Wake Relay integration in door/src/server.mjs (GET /wake/v1/keys,
//    GET /wake/v1/events SSE subscription, POST /wake/v1/ack)
// 3. Recipient isolation, broadcast sender exclusion, dedupe, metadata-only envelopes,
//    and idle zero wake/model calls.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { createOAuth } from '../src/oauth.mjs';
import { createApp, extractCommittedCourierMessage } from '../src/server.mjs';
import { bootstrapWakeRelay } from '../src/wake-bootstrap.mjs';
import { TOOL_POLICY } from '../src/catalog.mjs';
import { createWakeRelay, createRelaySigningKey } from '../../spoke/hands-mcp/src/wake-relay.mjs';
import { createDeviceRegistry, enrollDeviceIdentity, loadDeviceIdentity } from '../../spoke/src/autonudge/device-identity.mjs';
import { verifyWakeEnvelope } from '../../spoke/hands-mcp/src/shared/wake-protocol.mjs';

const BASE_ENV = {
  PUBLIC_URL: 'https://door.example.test',
  AUTH_PASSPHRASE: 'connect-pass',
  DOOR_FLAVOUR: 'scribe',
  MEMORY_BACKEND_RESOURCE: 'https://door.example.test/mcp-memory',
  MEMORY_BACKEND_BASE: 'http://127.0.0.1:1',
};

const MEMORY_CATALOG = [
  { name: 'search_memory', description: 'search', inputSchema: { type: 'object' } },
  { name: 'read_memory', description: 'read', inputSchema: { type: 'object' } },
  { name: 'graph_neighbors', description: 'graph', inputSchema: { type: 'object' } },
  { name: 'inbox_status', description: 'status', inputSchema: { type: 'object' } },
  { name: 'message_receipts', description: 'receipts', inputSchema: { type: 'object' } },
  { name: 'list_agents', description: 'agents', inputSchema: { type: 'object' } },
  { name: 'check_inbox', description: 'check', inputSchema: { type: 'object' } },
  { name: 'read_message', description: 'read msg', inputSchema: { type: 'object' } },
  { name: 'mark_read', description: 'mark', inputSchema: { type: 'object' } },
  { name: 'ack_message', description: 'ack', inputSchema: { type: 'object' } },
  { name: 'send_message', description: 'send', inputSchema: { type: 'object' } },
  { name: 'save_memory', description: 'save', inputSchema: { type: 'object' } },
  { name: 'unlisted_future_tool', description: 'unknown', inputSchema: { type: 'object' } },
];

async function mintToken(oauth, scopes) {
  const client = oauth.provider.clientsStore.registerClient({
    client_name: 'test-client',
    redirect_uris: ['https://app.example.test/cb'],
  });
  let html = '';
  await oauth.provider.authorize(
    client,
    { redirectUri: 'https://app.example.test/cb', codeChallenge: 'x', scopes, state: 's1' },
    { status() { return this; }, set() { return this; }, send(h) { html = h; } },
  );
  const pendingId = /name="pending_id" value="([^"]+)"/.exec(html)[1];
  const url = oauth.approve(pendingId);
  const code = new URL(url).searchParams.get('code');
  const out = await oauth.provider.exchangeAuthorizationCode(
    { client_id: client.client_id },
    code,
    undefined,
    'https://app.example.test/cb',
  );
  return out.access_token;
}

async function mcpCall(base, token, method, params = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

function makeTestProtector() {
  return {
    scheme: 'test-xor',
    protect: (buf) => Buffer.from(buf.map((b) => b ^ 0x5a)),
    unprotect: (buf) => Buffer.from(buf.map((b) => b ^ 0x5a)),
    restrictPath: () => {},
  };
}

test('least-privilege read scope: memory.read allows pure reads only and blocks mutating/unknown tools', async () => {
  assert.equal(TOOL_POLICY.inbox_status.scope, 'memory.read');
  assert.equal(TOOL_POLICY.message_receipts.scope, 'memory.read');
  assert.equal(TOOL_POLICY.list_agents.scope, 'memory.read');
  assert.equal(TOOL_POLICY.graph_neighbors.scope, 'memory.read');
  for (const mut of ['check_inbox', 'read_message', 'mark_read', 'ack_message', 'send_message', 'save_memory']) {
    assert.equal(TOOL_POLICY[mut].scope, 'memory.write', `${mut} must require memory.write`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'door-scope-'));
  const backendCalls = [];
  const backends = {
    ready: () => true,
    catalog: async () => MEMORY_CATALOG,
    callTool: async (_backend, name, args) => {
      backendCalls.push({ name, args });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: name }) }] };
    },
  };
  const config = loadConfig(BASE_ENV);
  const oauth = createOAuth({
    resourceId: `${config.publicUrl}${config.mcpPath}`,
    stateFile: join(dir, 'oauth-state.json'),
    scopes: config.scopes,
    defaultScopes: config.defaultScopes,
    flavour: config.flavour,
  });
  const app = createApp({ config, oauth, backends });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const readTok = await mintToken(oauth, ['memory.read']);

    // tools/list hides mutating and unknown tools from memory.read tokens
    const listed = await mcpCall(base, readTok, 'tools/list');
    const names = listed.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['graph_neighbors', 'inbox_status', 'list_agents', 'message_receipts', 'read_memory', 'search_memory']);

    // Read-only Courier/Graph tools succeed with memory.read only
    for (const toolName of ['inbox_status', 'message_receipts', 'list_agents', 'graph_neighbors']) {
      const r = await mcpCall(base, readTok, 'tools/call', { name: toolName, arguments: {} });
      assert.equal(Boolean(r.result.isError), false, `${toolName} should succeed with memory.read`);
    }
    assert.equal(backendCalls.length, 4);

    // Mutating Courier tools and unknown tools fail closed with accurate memory.write error
    for (const toolName of ['check_inbox', 'read_message', 'mark_read', 'ack_message', 'send_message', 'unlisted_future_tool']) {
      const r = await mcpCall(base, readTok, 'tools/call', { name: toolName, arguments: {} });
      assert.equal(r.result.isError, true, `${toolName} must be refused for memory.read`);
      const text = r.result.content.map((c) => c.text).join('');
      assert.match(text, /not granted memory\.write/i);
    }
    // Backend must NEVER have been called for any refused tool
    assert.equal(backendCalls.length, 4);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('relay integration: SSE event subscription, strict recipient isolation, dedupe, metadata-only envelopes, and idle zero calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'door-relay-'));
  const protector = makeTestProtector();
  const deviceRegistry = createDeviceRegistry();

  const pubA = await enrollDeviceIdentity({ tenantId: 'tenant-a', deviceId: 'pc-a', storePath: join(dir, 'dev-a.json'), protector });
  const pubB = await enrollDeviceIdentity({ tenantId: 'tenant-b', deviceId: 'pc-b', storePath: join(dir, 'dev-b.json'), protector });
  await deviceRegistry.enroll(pubA);
  await deviceRegistry.enroll(pubB);
  const devA = await loadDeviceIdentity({ storePath: join(dir, 'dev-a.json'), protector });
  const devB = await loadDeviceIdentity({ storePath: join(dir, 'dev-b.json'), protector });

  const signingKey = createRelaySigningKey();
  const wakeRelay = createWakeRelay({ signingKey, deviceRegistry, pollWaitMs: 500, heartbeatMs: 0 });

  let nextMsgId = 100;
  const backends = {
    ready: () => true,
    catalog: async () => MEMORY_CATALOG,
    callTool: async (_backend, name, args) => {
      if (name === 'send_message') {
        const id = ++nextMsgId;
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              sent: true,
              message: {
                id,
                thread_id: args.thread_id || id,
                from: args.from || 'chatgpt',
                to: args.to,
                subject: args.subject || 'SECRET_SUBJECT_DO_NOT_LEAK',
                body: args.body || 'SECRET_BODY_DO_NOT_LEAK',
              },
            }),
          }],
        };
      }
      return { content: [{ type: 'text', text: '{}' }] };
    },
  };

  // Deliberately return ALL seats on tenant-a to verify server.mjs enforces strict recipient isolation!
  const resolveWakeTargets = () => [
    { tenantId: 'tenant-a', deviceId: 'pc-a', seatId: 'claude.ai', provider: 'browser' },
    { tenantId: 'tenant-a', deviceId: 'pc-a', seatId: 'chatgpt', provider: 'browser' },
    { tenantId: 'tenant-a', deviceId: 'pc-a', seatId: 'gemini', provider: 'browser' },
  ];

  const config = loadConfig(BASE_ENV);
  const oauth = createOAuth({
    resourceId: `${config.publicUrl}${config.mcpPath}`,
    stateFile: join(dir, 'oauth-state.json'),
    scopes: config.scopes,
    defaultScopes: config.defaultScopes,
    flavour: config.flavour,
  });
  const app = createApp({ config, oauth, backends, wakeRelay, resolveWakeTargets });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  try {
    // 1. Key endpoint serves relay public Ed25519 JWK
    const keyRes = await fetch(`${base}/wake/v1/keys`);
    assert.equal(keyRes.status, 200);
    const keyDoc = await keyRes.json();
    assert.equal(keyDoc.keyId, signingKey.keyId);
    assert.equal(keyDoc.publicKeyJwk.x, signingKey.publicKeyX);

    // 2. Unauthenticated SSE subscribe is rejected (401)
    const unauth = await fetch(`${base}/wake/v1/events`);
    assert.equal(unauth.status, 401);

    // 3. Open persistent outbound SSE subscriptions for pc-a (tenant-a) and pc-b (tenant-b)
    const openSse = async (dev, signal) => {
      const assertion = dev.signAssertion({ method: 'GET', path: '/wake/v1/events' });
      const res = await fetch(`${base}/wake/v1/events`, {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          'x-helmian-tenant': dev.tenantId,
          'x-helmian-device': dev.deviceId,
          'x-helmian-device-auth': JSON.stringify(assertion),
        },
        signal,
      });
      assert.equal(res.status, 200);
      assert.match(String(res.headers.get('content-type')), /text\/event-stream/i);
      const events = [];
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n\n')) >= 0) {
              const frame = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              const dataLine = frame.split(/\r?\n/).find((l) => l.startsWith('data:'));
              if (dataLine) events.push(JSON.parse(dataLine.slice(5).trim()));
            }
          }
        } catch {}
      })();
      return events;
    };

    const eventsA = await openSse(devA, ctrlA.signal);
    const eventsB = await openSse(devB, ctrlB.signal);

    // Idle check: zero wake events pushed while idle
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(eventsA.length, 0);
    assert.equal(eventsB.length, 0);
    assert.equal(wakeRelay.subscriberCount('tenant-a', 'pc-a'), 1);

    // 4. Direct send_message from chatgpt -> claude.ai: ONLY claude.ai wakes (strict recipient isolation)
    const rwTok = await mintToken(oauth, ['memory.read', 'memory.write']);
    const sendRes = await mcpCall(base, rwTok, 'tools/call', {
      name: 'send_message',
      arguments: { from: 'chatgpt', to: 'claude.ai', subject: 'TOP_SECRET_SUBJ', body: 'TOP_SECRET_BODY' },
    });
    assert.equal(Boolean(sendRes.result.isError), false);

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(eventsA.length, 1, 'direct mail must wake ONLY the single named recipient');
    assert.equal(eventsB.length, 0, 'other tenant must receive zero wakes');

    const v1 = verifyWakeEnvelope({
      publicKeyX: signingKey.publicKeyX,
      expectedKeyId: signingKey.keyId,
      envelope: eventsA[0],
      expectedTenantId: 'tenant-a',
      expectedDeviceId: 'pc-a',
    });
    assert.equal(v1.ok, true);
    assert.equal(v1.claims.seatId, 'claude.ai');
    assert.equal(v1.claims.messageId, 101);
    const decodedPayload = Buffer.from(eventsA[0].payload, 'base64url').toString('utf8');
    assert.ok(!decodedPayload.includes('TOP_SECRET_SUBJ'), 'subject must never enter wake envelope');
    assert.ok(!decodedPayload.includes('TOP_SECRET_BODY'), 'body must never enter wake envelope');

    // 5. Dedupe: re-enqueuing same (seatId, messageId) emits ZERO duplicate SSE events
    wakeRelay.enqueueScribeEvent({
      tenantId: 'tenant-a',
      deviceId: 'pc-a',
      seatId: 'claude.ai',
      provider: 'browser',
      messageId: 101,
      threadId: 101,
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(eventsA.length, 1, 'duplicate enqueue must not push duplicate SSE event');

    // 6. Broadcast send_message from chatgpt -> all: wakes claude.ai and gemini, NEVER self-wakes sender chatgpt
    await mcpCall(base, rwTok, 'tools/call', {
      name: 'send_message',
      arguments: { from: 'chatgpt', to: 'all', subject: 'Broadcast', body: 'Hello fleet' },
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(eventsA.length, 3, 'broadcast must wake claude.ai and gemini but NOT sender chatgpt');
    const seats = eventsA.slice(1).map((env) => verifyWakeEnvelope({
      publicKeyX: signingKey.publicKeyX,
      envelope: env,
      expectedTenantId: 'tenant-a',
      expectedDeviceId: 'pc-a',
    }).claims.seatId).sort();
    assert.deepEqual(seats, ['claude.ai', 'gemini']);
    assert.equal(eventsB.length, 0);
  } finally {
    ctrlA.abort();
    ctrlB.abort();
    wakeRelay.closeAllSubscribers();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapWakeRelay persists signing key, reloads devices/targets, strips SCRIBE MAILBOX banner, and exposes /health commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'door-boot-'));
  try {
    // Banner stripping regression test
    const withBanner = extractCommittedCourierMessage({
      content: [{
        type: 'text',
        text: '===== SCRIBE MAILBOX =====\nMail waiting for antigravity: 1 unread letter.\n===== /SCRIBE MAILBOX =====\n\n{"sent":true,"message":{"id":2099,"thread_id":2099,"from":"antigravity","to":"chatgpt"}}',
      }],
    });
    assert.deepEqual(withBanner, { messageId: 2099, threadId: 2099, to: 'chatgpt', from: 'antigravity' });

    const config = loadConfig({ ...BASE_ENV, STATE_DIR: dir, DOOR_BUILD_SHA: 'testsha123' });
    const boot1 = bootstrapWakeRelay({ config });
    const boot2 = bootstrapWakeRelay({ config });
    assert.equal(boot1.wakeRelay.signingKey.keyId, boot2.wakeRelay.signingKey.keyId, 'signing key must persist across restarts');

    writeFileSync(boot1.targetsFile, JSON.stringify([
      { tenantId: 'troy', deviceId: 'pc-troy', seatId: 'chatgpt', provider: 'browser' },
    ]), 'utf8');
    assert.equal(boot1.resolveWakeTargets().length, 1);

    const oauth = createOAuth({
      resourceId: `${config.publicUrl}${config.mcpPath}`,
      stateFile: join(dir, 'oauth-state.json'),
      scopes: config.scopes,
      defaultScopes: config.defaultScopes,
      flavour: config.flavour,
    });
    const backends = { ready: () => true, catalog: async () => MEMORY_CATALOG, callTool: async () => ({ content: [] }) };
    const app = createApp({
      config,
      oauth,
      backends,
      wakeRelay: boot1.wakeRelay,
      resolveWakeTargets: boot1.resolveWakeTargets,
    });
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const hRes = await fetch(`${base}/health`);
      assert.equal(hRes.status, 200);
      const hJson = await hRes.json();
      assert.equal(hJson.commit, 'testsha123');
      assert.equal(hJson.wake_relay, true);
      assert.equal(hJson.wake_key_id, boot1.wakeRelay.signingKey.keyId);
      const kRes = await fetch(`${base}/wake/v1/keys`);
      assert.equal(kRes.status, 200);
      const kJson = await kRes.json();
      assert.equal(kJson.keyId, boot1.wakeRelay.signingKey.keyId);
    } finally {
      boot1.wakeRelay.closeAllSubscribers();
      boot2.wakeRelay.closeAllSubscribers();
      server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
