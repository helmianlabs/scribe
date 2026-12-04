import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScribeMcpClient, createScribeTokenProvider } from '../bin/autonudge-spoke.mjs';
import { createScribeReceiptVerifier, validateCorrelatedScribeReceipt } from '../src/autonudge/wake-adapters.mjs';
import { buildAuthorizeUrl, createOAuthTokenProvider, describeOAuthState, loadOAuthState, loginInteractive, pkcePair, saveOAuthState } from '../src/autonudge/scribe-oauth.mjs';

function mcpFetch(handler, calls) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, auth: init.headers.authorization, name: body.params.name, args: body.params.arguments });
    const result = handler(body.params.name, body.params.arguments);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } }), { status: 200 });
  };
}

test('receipt check asks as the sender and reads sent[].receipts', async () => {
  const calls = [];
  const fetchImpl = mcpFetch((name, args) => {
    assert.equal(name, 'message_receipts');
    if (args.agent_name !== 'paul') return { agent: args.agent_name, sent: [] };
    return { agent: 'paul', sent: [{ id: 2440, to: 'chatgpt', status: 'read', receipts: [
      { agent: 'chatgpt', kind: 'delivered', at: '2026-12-04T22:13:00.000Z', note: null },
      { agent: 'chatgpt', kind: 'read', at: '2026-12-04T22:13:05.000Z', note: null },
    ] }] };
  }, calls);
  const client = createScribeMcpClient({ url: 'https://scribe.example/mcp', tokenProvider: async () => 'tok', fetchImpl });
  const verify = createScribeReceiptVerifier(client);
  const expected = { tenantId: 'troy', seatId: 'chatgpt', from: 'paul', messageId: 2440, correlationId: 'corr_1', envelopeId: 'wake_1' };
  const check = await verify(expected);
  assert.equal(calls[0].args.agent_name, 'paul');
  assert.deepEqual(calls[0].args.message_ids, [2440]);
  assert.equal(calls[0].auth, 'Bearer tok');
  assert.equal(check.read, true);
  assert.equal(validateCorrelatedScribeReceipt(check, expected).ok, true);
});

test('receipt check without a read receipt is not confirmed, and old shape still parses', async () => {
  const calls = [];
  const fetchImpl = mcpFetch(() => ({ agent: 'paul', sent: [{ id: 7, to: 'chatgpt', status: 'waiting', receipts: [] }] }), calls);
  const client = createScribeMcpClient({ url: 'https://scribe.example/mcp', fetchImpl });
  const r = await client.getMessageReceipts({ seatId: 'chatgpt', from: 'paul', messageId: 7 });
  assert.equal(r.read, false);
  const legacy = mcpFetch(() => ({ messages: [{ id: 8, receipts: [{ agent: 'chatgpt', kind: 'ack' }] }] }), []);
  const r2 = await createScribeMcpClient({ url: 'https://scribe.example/mcp', fetchImpl: legacy }).getMessageReceipts({ seatId: 'chatgpt', messageId: 8 });
  assert.equal(r2.read, true);
});

test('env token wins; otherwise the saved OAuth sign-in is used', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'an-oauth-'));
  await saveOAuthState(join(dir, 'scribe-oauth.json'), { accessToken: 'oauth-tok', refreshToken: 'r', expiresAt: Date.now() + 3600_000, tokenEndpoint: 'https://x/token', clientId: 'c' }, { platform: 'linux' });
  const withEnv = createScribeTokenProvider({ tokenEnv: 'AN_TEST_TOKEN' }, { env: { AN_TEST_TOKEN: 'env-tok' }, stateDir: dir });
  assert.equal(await withEnv(), 'env-tok');
  const noEnv = createScribeTokenProvider({ tokenEnv: 'AN_TEST_TOKEN' }, { env: {}, stateDir: dir });
  assert.equal(await noEnv(), 'oauth-tok');
  const none = createScribeTokenProvider({}, { env: {}, stateDir: join(dir, 'missing') });
  assert.equal(await none(), null);
  if (process.platform !== 'win32') assert.equal((await stat(join(dir, 'scribe-oauth.json'))).mode & 0o777, 0o600);
});

test('token provider refreshes before expiry and saves the new token once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'an-oauth-'));
  const file = join(dir, 'scribe-oauth.json');
  await saveOAuthState(file, { accessToken: 'old', refreshToken: 'r1', expiresAt: Date.now() + 60_000, tokenEndpoint: 'https://scribe.example/token', clientId: 'cid', resource: 'https://scribe.example/mcp' }, { platform: 'linux' });
  let posts = 0;
  const fetchImpl = async (url, init) => {
    posts += 1;
    const form = new URLSearchParams(init.body);
    assert.equal(form.get('grant_type'), 'refresh_token');
    assert.equal(form.get('refresh_token'), 'r1');
    assert.equal(form.get('client_id'), 'cid');
    return new Response(JSON.stringify({ access_token: 'new', refresh_token: 'r2', expires_in: 3600 }), { status: 200 });
  };
  const provider = createOAuthTokenProvider({ file, fetchImpl, save: (f, s) => saveOAuthState(f, s, { platform: 'linux' }) });
  const [a, b] = await Promise.all([provider(), provider()]);
  assert.equal(a, 'new'); assert.equal(b, 'new'); assert.equal(posts, 1);
  const saved = await loadOAuthState(file);
  assert.equal(saved.refreshToken, 'r2');
  assert.equal(await provider(), 'new');
  assert.equal(posts, 1);
});

test('refresh failure keeps an unexpired token and drops an expired one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'an-oauth-'));
  const file = join(dir, 'scribe-oauth.json');
  const fail = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  await saveOAuthState(file, { accessToken: 'still', refreshToken: 'r', expiresAt: Date.now() + 60_000, tokenEndpoint: 'https://x/token', clientId: 'c' }, { platform: 'linux' });
  assert.equal(await createOAuthTokenProvider({ file, fetchImpl: fail })(), 'still');
  await saveOAuthState(file, { accessToken: 'gone', refreshToken: 'r', expiresAt: Date.now() - 1000, tokenEndpoint: 'https://x/token', clientId: 'c' }, { platform: 'linux' });
  assert.equal(await createOAuthTokenProvider({ file, fetchImpl: fail })(), null);
});

test('status never includes token values', () => {
  const s = describeOAuthState({ accessToken: 'secret-a', refreshToken: 'secret-r', baseUrl: 'https://x', scope: 'memory.read', expiresAt: 1 });
  assert.equal(JSON.stringify(s).includes('secret'), false);
  assert.equal(s.canRefresh, true);
});

test('authorize URL carries PKCE S256, memory.read and the loopback redirect', () => {
  const { verifier, challenge } = pkcePair();
  assert.ok(verifier.length >= 43 && challenge.length >= 43);
  const u = new URL(buildAuthorizeUrl({ authorization_endpoint: 'https://scribe.example/authorize' }, { clientId: 'cid', redirectUri: 'http://127.0.0.1:5555/callback', state: 's', challenge, resource: 'https://scribe.example/mcp' }));
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('scope'), 'memory.read');
  assert.equal(u.searchParams.get('redirect_uri'), 'http://127.0.0.1:5555/callback');
});

test('interactive login: register, loopback callback, code exchange, saved owner-only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'an-oauth-'));
  const file = join(dir, 'scribe-oauth.json');
  const base = 'https://scribe.example';
  let registeredRedirect = null;
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/.well-known/oauth-authorization-server')) {
      return new Response(JSON.stringify({ authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, code_challenge_methods_supported: ['S256'], scopes_supported: ['memory.read'] }), { status: 200 });
    }
    if (url === `${base}/register`) {
      const b = JSON.parse(init.body);
      registeredRedirect = b.redirect_uris[0];
      assert.equal(b.token_endpoint_auth_method, 'none');
      return new Response(JSON.stringify({ client_id: 'cid-1' }), { status: 201 });
    }
    if (url === `${base}/token`) {
      const f = new URLSearchParams(init.body);
      assert.equal(f.get('grant_type'), 'authorization_code');
      assert.equal(f.get('code'), 'the-code');
      assert.equal(f.get('redirect_uri'), registeredRedirect);
      assert.ok(f.get('code_verifier'));
      return new Response(JSON.stringify({ access_token: 'acc', refresh_token: 'ref', expires_in: 3600, scope: 'memory.read' }), { status: 200 });
    }
    throw new Error(`unexpected ${url}`);
  };
  const open = (authUrl) => {
    const u = new URL(authUrl);
    const cb = new URL(u.searchParams.get('redirect_uri'));
    assert.equal(cb.hostname, '127.0.0.1');
    cb.searchParams.set('code', 'the-code');
    cb.searchParams.set('state', u.searchParams.get('state'));
    setTimeout(() => { fetch(cb).catch(() => {}); }, 10);
  };
  const status = await loginInteractive({ baseUrl: base, file, fetchImpl, open, save: (f, s) => saveOAuthState(f, s, { platform: 'linux' }) });
  assert.equal(status.signedIn, true);
  assert.equal(JSON.stringify(status).includes('acc'), false);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.accessToken, 'acc');
  assert.equal(saved.clientId, 'cid-1');
});

test('interactive login rejects a callback with the wrong state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'an-oauth-'));
  const base = 'https://scribe.example';
  const fetchImpl = async (url) => {
    if (url.endsWith('/.well-known/oauth-authorization-server')) return new Response(JSON.stringify({ authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register` }), { status: 200 });
    if (url === `${base}/register`) return new Response(JSON.stringify({ client_id: 'c' }), { status: 201 });
    throw new Error('token must not be requested');
  };
  const open = (authUrl) => {
    const cb = new URL(new URL(authUrl).searchParams.get('redirect_uri'));
    cb.searchParams.set('code', 'x'); cb.searchParams.set('state', 'wrong');
    setTimeout(() => { fetch(cb).catch(() => {}); }, 10);
  };
  await assert.rejects(loginInteractive({ baseUrl: base, file: join(dir, 'o.json'), fetchImpl, open }), /refused/);
});
