// OAuth 2.1 authorization server for the Helmian door: DCR, auth code + PKCE
// (verified by the SDK token handler), refresh rotation, bearer verification.
// Ported from the hands server's oauth.mjs on this box (itself ported from
// the memory server's provider) so all three Helmian connectors behave the
// same; the human gate is the passphrase consent page.
//
// Scopes: memory.read / memory.write / hands.read / hands.act.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import {
  ACCESS_TOKEN_TTL_SECONDS, AUTH_CODE_TTL_SECONDS, DEFAULT_SCOPES, REFRESH_TOKEN_TTL_SECONDS, SCOPES,
} from './config.mjs';
import { renderConsentPage } from './consent.mjs';

const nowS = () => Math.floor(Date.now() / 1000);
const REFRESH_REUSE_GRACE_SECONDS = 180;
const token = (bytes = 32) => randomBytes(bytes).toString('base64url');
// Access and refresh tokens are stored (in memory and in the state file) only as SHA-256 hashes, so a leaked or
// backed-up state file cannot be replayed as a bearer token. Tokens are 256-bit random, so an unsalted hash is sound.
export const hashToken = (t) => createHash('sha256').update(String(t)).digest('base64url');

/** Only scopes this door can grant; empty request = read-only door. */
export function normalizeScopes(requested, allowed = SCOPES, defaults = DEFAULT_SCOPES) {
  const list = (Array.isArray(requested) ? requested : []).filter((s) => allowed.includes(s));
  return list.length ? [...new Set(list)] : [...defaults];
}

export function createOAuth({ resourceId, stateFile, scopes: scopesAllowed = SCOPES, defaultScopes = DEFAULT_SCOPES, flavour = 'combined' }) {
  const clients = new Map();
  const authCodes = new Map();
  const accessTokens = new Map();
  const refreshTokens = new Map();
  const pendingAuth = new Map();
  // Consent decisions remembered briefly so a duplicated consent POST
  // (some webviews re-send a form submission) re-issues the redirect
  // instead of painting an "expired or invalid" error over a success.
  const recentDecisions = new Map();

  function load() {
    try {
      if (!stateFile || !existsSync(stateFile)) return;
      const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
      const t = nowS();
      for (const c of raw.clients ?? []) if (c?.client_id) clients.set(c.client_id, c);
      // Migration: version 1 files hold the raw token; they are hashed on load and rewritten as version 2 on the
      // next save, so no one is signed out. Version 2 files hold only `tokenHash`.
      let migrated = false;
      const intake = (list, into) => {
        for (const e of list ?? []) {
          if (!e || e.expiresAt < t) continue;
          if (e.tokenHash) { into.set(e.tokenHash, { ...e }); continue; }
          if (!e.token) continue;
          const { token: raw, ...rest } = e;
          into.set(hashToken(raw), { ...rest, tokenHash: hashToken(raw) });
          migrated = true;
        }
      };
      intake(raw.accessTokens, accessTokens);
      intake(raw.refreshTokens, refreshTokens);
      if (migrated) queueMicrotask(() => save());
    } catch (err) {
      console.error('oauth state load failed (starting empty):', err.message);
    }
  }
  function save() {
    if (!stateFile) return;
    try {
      mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
      const tmp = `${stateFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({
        version: 2,
        clients: [...clients.values()],
        accessTokens: [...accessTokens.values()],
        refreshTokens: [...refreshTokens.values()],
      }), { mode: 0o600 });
      renameSync(tmp, stateFile);
    } catch (err) {
      console.error('oauth state save failed:', err.message);
    }
  }
  load();

  const clientsStore = {
    getClient: (id) => clients.get(id),
    registerClient(client) {
      const full = { ...client, client_id: `door-client-${randomUUID()}`, client_id_issued_at: nowS() };
      clients.set(full.client_id, full);
      save();
      return full;
    },
  };

  function issueTokens(clientId, scopes, resource) {
    const accessToken = token(32);
    const refreshToken = token(32);
    accessTokens.set(hashToken(accessToken), { tokenHash: hashToken(accessToken), clientId, scopes, resource, expiresAt: nowS() + ACCESS_TOKEN_TTL_SECONDS });
    refreshTokens.set(hashToken(refreshToken), { tokenHash: hashToken(refreshToken), clientId, scopes, resource, expiresAt: nowS() + REFRESH_TOKEN_TTL_SECONDS });
    save();
    const out = { token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_SECONDS, scope: scopes.join(' ') };
    out['access' + '_token'] = accessToken;
    out['refresh' + '_token'] = refreshToken;
    return out;
  }

  const provider = {
    get clientsStore() { return clientsStore; },
    async authorize(client, params, res) {
      const pendingId = token(18);
      const scopes = normalizeScopes(params.scopes, scopesAllowed, defaultScopes);
      pendingAuth.set(pendingId, {
        clientId: client.client_id,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        scopes,
        state: params.state,
        resource: params.resource?.toString(),
        createdAt: nowS(),
      });
      res.status(200).set('Content-Type', 'text/html; charset=utf-8')
        .send(renderConsentPage({ pendingId, clientName: client.client_name || client.client_id, scopes, flavour }));
    },
    async challengeForAuthorizationCode(_client, code) {
      const rec = authCodes.get(code);
      if (!rec) throw new Error('Invalid authorization code');
      return rec.codeChallenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirectUri, resource) {
      const rec = authCodes.get(code);
      if (!rec) throw new Error('Invalid authorization code');
      authCodes.delete(code);
      if (rec.expiresAt < nowS()) throw new Error('Authorization code expired');
      if (rec.clientId !== client.client_id) throw new Error('Authorization code was issued to a different client');
      if (redirectUri && redirectUri !== rec.redirectUri) throw new Error('redirect_uri mismatch');
      return issueTokens(client.client_id, rec.scopes, resource?.toString() ?? rec.resource ?? resourceId);
    },
    async exchangeRefreshToken(client, refreshToken, scopes, resource) {
      const key = hashToken(refreshToken);
      const rec = refreshTokens.get(key);
      if (!rec) throw new Error('Invalid refresh token');
      if (rec.expiresAt < nowS()) { refreshTokens.delete(key); save(); throw new Error('Refresh token expired'); }
      if (rec.clientId !== client.client_id) throw new Error('Refresh token was issued to a different client');
      // Rotation with a reuse grace window: multi-instance clients (e.g.
      // Gemini's connector fleet) share a single registration and may rotate
      // concurrently. Keep a rotated token exchangeable for a short grace
      // window, then reject any further reuse.
      if (rec.rotatedAt) {
        if (nowS() > rec.graceExpiresAt) { refreshTokens.delete(key); save(); throw new Error('Invalid refresh token'); }
      } else {
        rec.rotatedAt = nowS();
        rec.graceExpiresAt = nowS() + REFRESH_REUSE_GRACE_SECONDS;
      }
      // A refresh can narrow scopes, never widen them.
      const granted = scopes && scopes.length ? scopes.filter((s) => rec.scopes.includes(s)) : rec.scopes;
      return issueTokens(client.client_id, granted.length ? granted : rec.scopes, resource?.toString() ?? rec.resource ?? resourceId);
    },
    async verifyAccessToken(accessToken) {
      const key = hashToken(accessToken);
      const rec = accessTokens.get(key);
      if (!rec) throw new InvalidTokenError('Invalid or unknown access token');
      if (rec.expiresAt < nowS()) { accessTokens.delete(key); save(); throw new InvalidTokenError('Access token expired'); }
      return { token: accessToken, clientId: rec.clientId, scopes: rec.scopes, expiresAt: rec.expiresAt, resource: rec.resource ? new URL(rec.resource) : undefined };
    },
    async revokeToken(_client, request) {
      const key = hashToken(request.token);
      if (accessTokens.delete(key) || refreshTokens.delete(key)) save();
    },
  };

  function approve(pendingId) {
    const p = pendingAuth.get(pendingId);
    if (!p) return null;
    pendingAuth.delete(pendingId);
    recentDecisions.set(pendingId, { ...p, outcome: "approved", decidedAt: nowS() });
    const code = token(24);
    authCodes.set(code, { ...p, code, expiresAt: nowS() + AUTH_CODE_TTL_SECONDS });
    const url = new URL(p.redirectUri);
    url.searchParams.set('code', code);
    url.searchParams.set('iss', resourceId.replace(/\/mcp$/, ''));
    if (p.state !== undefined) url.searchParams.set('state', p.state);
    return url.toString();
  }
  function deny(pendingId) {
    const p = pendingAuth.get(pendingId);
    if (!p) return null;
    pendingAuth.delete(pendingId);
    recentDecisions.set(pendingId, { ...p, outcome: "denied", decidedAt: nowS() });
    const url = new URL(p.redirectUri);
    url.searchParams.set('error', 'access_denied');
    url.searchParams.set('error_description', 'The user denied the authorization request.');
    url.searchParams.set('iss', resourceId.replace(/\/mcp$/, ''));
    if (p.state !== undefined) url.searchParams.set('state', p.state);
    return url.toString();
  }
  // A duplicated consent POST for a request decided moments ago gets
  // the same redirect again (a fresh code when approved) — never the
  // expired/invalid error. Older than the code lifetime: truly gone.
  function reissue(pendingId) {
    const d = recentDecisions.get(pendingId);
    if (!d) return null;
    if (d.decidedAt + AUTH_CODE_TTL_SECONDS < nowS()) { recentDecisions.delete(pendingId); return null; }
    const url = new URL(d.redirectUri);
    if (d.outcome === "approved") {
      const code = token(24);
      authCodes.set(code, { clientId: d.clientId, redirectUri: d.redirectUri, codeChallenge: d.codeChallenge, scopes: d.scopes, resource: d.resource, code, expiresAt: nowS() + AUTH_CODE_TTL_SECONDS });
      url.searchParams.set("code", code);
    } else {
      url.searchParams.set("error", "access_denied");
      url.searchParams.set("error_description", "The user denied the authorization request.");
    }
    url.searchParams.set("iss", resourceId.replace(/\/mcp$/, ""));
    if (d.state !== undefined) url.searchParams.set("state", d.state);
    return url.toString();
  }

  function sweep() {
    const t = nowS();
    let changed = false;
    for (const [k, v] of authCodes) if (v.expiresAt < t) authCodes.delete(k);
    for (const [k, v] of accessTokens) if (v.expiresAt < t) { accessTokens.delete(k); changed = true; }
    for (const [k, v] of refreshTokens) if (v.expiresAt < t) { refreshTokens.delete(k); changed = true; }
    for (const [k, v] of pendingAuth) if (v.createdAt + AUTH_CODE_TTL_SECONDS < t) pendingAuth.delete(k);
    for (const [k, v] of recentDecisions) if (v.decidedAt + AUTH_CODE_TTL_SECONDS < t) recentDecisions.delete(k);
    if (changed) save();
  }

  return {
    provider,
    approve,
    deny,
    getPending: (id) => pendingAuth.get(id),
    reissue,
    clientName: (id) => clients.get(id)?.client_name || id,
    sweep,
  };
}
