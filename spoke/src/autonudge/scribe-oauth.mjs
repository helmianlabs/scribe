// Self-renewing Scribe OAuth sign-in for the AutoNudge runner's receipt check.
//
// Same flow as Guard's background/scribe-auth.js:
//   GET  /.well-known/oauth-authorization-server
//   POST /register   (RFC 7591, public client, token_endpoint_auth_method "none")
//   GET  /authorize  (PKCE S256, scope memory.read, resource <base>/mcp)
//   POST /token      (authorization_code, then refresh_token before expiry)
//
// The only listener is the one-time `login` command's loopback redirect on
// 127.0.0.1 (random port). It accepts exactly one matching callback and closes,
// or closes after the timeout. The daemon itself never listens.
//
// Tokens live in <stateDir>/scribe-oauth.json, owner-only (0o600; on Windows
// the inherited ACL is replaced with the current user only). Token values are
// never logged or returned by any status function.

import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { readFile, writeFile, rename, chmod } from 'node:fs/promises';
import { join } from 'node:path';

export const RUNNER_SCOPE = 'memory.read';
export const RUNNER_CLIENT_NAME = 'Helmian AutoNudge runner';
export const OAUTH_FILE_NAME = 'scribe-oauth.json';
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const trimBase = (u) => String(u || '').replace(/\/+$/, '');

export function oauthFilePath(stateDir) {
  return join(stateDir, OAUTH_FILE_NAME);
}

export function pkcePair() {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

async function postJson(fetchImpl, url, body) {
  const r = await fetchImpl(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => null);
  return { status: r.status, json: j };
}

async function postForm(fetchImpl, url, form) {
  const r = await fetchImpl(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form).toString() });
  const j = await r.json().catch(() => null);
  return { status: r.status, json: j };
}

export async function discover(baseUrl, { fetchImpl = fetch } = {}) {
  const base = trimBase(baseUrl);
  const r = await fetchImpl(`${base}/.well-known/oauth-authorization-server`, { redirect: 'error', headers: { accept: 'application/json' } });
  const m = await r.json().catch(() => null);
  if (!r.ok || !m || !m.authorization_endpoint || !m.token_endpoint) throw new Error(`Scribe OAuth metadata unavailable (${r.status})`);
  if (Array.isArray(m.code_challenge_methods_supported) && !m.code_challenge_methods_supported.includes('S256')) throw new Error('Scribe does not support PKCE S256');
  if (Array.isArray(m.scopes_supported) && !m.scopes_supported.includes(RUNNER_SCOPE)) throw new Error(`Scribe does not offer the ${RUNNER_SCOPE} scope`);
  return m;
}

export async function registerClient(meta, redirectUri, { fetchImpl = fetch } = {}) {
  if (!meta.registration_endpoint) throw new Error('Scribe has no client registration endpoint');
  const { status, json } = await postJson(fetchImpl, meta.registration_endpoint, {
    client_name: RUNNER_CLIENT_NAME, redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: RUNNER_SCOPE,
  });
  if (status < 200 || status >= 300 || !json || !json.client_id) throw new Error(`Scribe client registration failed (${status})`);
  return json.client_id;
}

export function buildAuthorizeUrl(meta, { clientId, redirectUri, state, challenge, resource }) {
  const u = new URL(meta.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: RUNNER_SCOPE,
    state, code_challenge: challenge, code_challenge_method: 'S256', resource })) u.searchParams.set(k, v);
  return u.toString();
}

async function exchange(tokenEndpoint, form, { fetchImpl }) {
  const { status, json } = await postForm(fetchImpl, tokenEndpoint, form);
  if (status < 200 || status >= 300 || !json || !json.access_token) {
    const err = new Error(`Scribe token request failed (${status}${json && json.error ? ` ${json.error}` : ''})`);
    err.status = status;
    err.oauthError = json && json.error ? String(json.error) : null;
    throw err;
  }
  return json;
}

function expiryFrom(tok, now) {
  return now + (Number(tok.expires_in) > 0 ? Number(tok.expires_in) * 1000 : 3600 * 1000);
}

export async function saveOAuthState(file, state, { platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  try { await chmod(file, 0o600); } catch { /* best effort on Windows */ }
  if (platform === 'win32') {
    const user = process.env.USERDOMAIN && process.env.USERNAME ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
    if (user) spawnSyncImpl('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], { stdio: 'ignore', windowsHide: true });
  }
}

export async function loadOAuthState(file) {
  try {
    const j = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    return j && j.accessToken ? j : null;
  } catch {
    return null;
  }
}

/** Status without any token values. */
export function describeOAuthState(o) {
  if (!o) return { signedIn: false };
  return { signedIn: true, baseUrl: o.baseUrl, scope: o.scope, signedInAt: o.signedInAt || null, expiresAt: o.expiresAt || null, canRefresh: Boolean(o.refreshToken) };
}

/**
 * Returns a token provider: async () => access token or null.
 * Refreshes (and saves) when the token is within 5 minutes of expiry.
 * Concurrent callers share one refresh.
 */
export function createOAuthTokenProvider({ file, fetchImpl = fetch, now = () => Date.now(), save = saveOAuthState, load = loadOAuthState } = {}) {
  let inflight = null;
  return async function tokenProvider() {
    const o = await load(file);
    if (!o) return null;
    if (o.expiresAt - now() > REFRESH_MARGIN_MS) return o.accessToken;
    if (!o.refreshToken) return o.expiresAt > now() ? o.accessToken : null;
    if (!inflight) {
      inflight = (async () => {
        try {
          const tok = await exchange(o.tokenEndpoint, { grant_type: 'refresh_token', refresh_token: o.refreshToken, client_id: o.clientId, ...(o.resource ? { resource: o.resource } : {}) }, { fetchImpl });
          const next = { ...o, accessToken: tok.access_token, refreshToken: tok.refresh_token || o.refreshToken, expiresAt: expiryFrom(tok, now()), scope: String(tok.scope || o.scope || RUNNER_SCOPE) };
          await save(file, next);
          return next.accessToken;
        } catch {
          return o.expiresAt > now() ? o.accessToken : null;
        } finally {
          inflight = null;
        }
      })();
    }
    return inflight;
  };
}

export function openInBrowser(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  const [cmd, args] = platform === 'win32'
    ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawnImpl(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref(); return true; } catch { return false; }
}

/**
 * One-time interactive sign-in. Opens the browser to Scribe's /authorize page
 * and waits on a 127.0.0.1 loopback redirect for the code.
 */
export async function loginInteractive({
  baseUrl, file, fetchImpl = fetch, open = openInBrowser, timeoutMs = 10 * 60 * 1000, now = () => Date.now(),
  onAuthorizeUrl = null, save = saveOAuthState,
} = {}) {
  const base = trimBase(baseUrl);
  if (!/^https:\/\//.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)) throw new Error('Scribe URL must be https://');
  const meta = await discover(base, { fetchImpl });
  const { verifier, challenge } = pkcePair();
  const state = b64url(randomBytes(16));
  const resource = `${base}/mcp`;

  let settle;
  const done = new Promise((res, rej) => { settle = { res, rej }; });
  done.catch(() => {});
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname !== '/callback') { res.writeHead(404).end(); return; }
    const ok = u.searchParams.get('state') === state && u.searchParams.get('code');
    res.writeHead(ok ? 200 : 400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(ok ? 'AutoNudge runner signed in to Scribe. You can close this tab.' : 'Sign-in was not completed. You can close this tab.');
    if (ok) settle.res(u.searchParams.get('code'));
    else settle.rej(new Error(`Scribe sign-in refused${u.searchParams.get('error') ? `: ${u.searchParams.get('error')}` : ''}`));
  });
  await new Promise((r, j) => { server.once('error', j); server.listen(0, '127.0.0.1', r); });
  const timer = setTimeout(() => settle.rej(new Error('Scribe sign-in timed out')), timeoutMs);
  try {
    const redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
    const clientId = await registerClient(meta, redirectUri, { fetchImpl });
    const url = buildAuthorizeUrl(meta, { clientId, redirectUri, state, challenge, resource });
    if (typeof onAuthorizeUrl === 'function') onAuthorizeUrl(url);
    if (open) open(url);
    const code = await done;
    const tok = await exchange(meta.token_endpoint, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier, resource }, { fetchImpl });
    const saved = {
      baseUrl: base, clientId, tokenEndpoint: meta.token_endpoint, resource,
      accessToken: tok.access_token, refreshToken: tok.refresh_token || null,
      expiresAt: expiryFrom(tok, now()), scope: String(tok.scope || RUNNER_SCOPE), signedInAt: now(),
    };
    await save(file, saved);
    return describeOAuthState(saved);
  } finally {
    clearTimeout(timer);
    server.close();
  }
}
