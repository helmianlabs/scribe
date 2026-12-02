// Helmian/Scribe Wake Relay Server module (server-side half of Commercial AutoNudge).
//
// Responsibilities:
// 1. Authenticates inbound Spoke outbound-TLS requests using app-layer Ed25519
//    device assertions verified against the enrolled device registry (supports revoke/rotate).
// 2. Mints compact Ed25519-signed wake envelopes from Scribe events (metadata ONLY:
//    tenant, device, seat, provider, messageId, threadId, nonce, capability='wake.read', actionHash).
//    NEVER places prompt/body/secrets/commands in wake envelopes.
// 3. Holds at-least-once wake records per device until Spoke sends a signed ACK
//    confirming accepted/read state; supports cursor-based replay on reconnect.

import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  buildWakeClaims,
  keyIdFromPublicKeyX,
  sha256Hex,
  signWakeEnvelope,
} from './shared/wake-protocol.mjs';

const MAX_RELAY_BODY_BYTES = 32 * 1024;

function sendJson(res, status, data) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readRawBody(req) {
  if (typeof req.rawBody === 'string') return Promise.resolve(req.rawBody);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_RELAY_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createRelaySigningKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const keyId = keyIdFromPublicKeyX(jwk.x);
  return Object.freeze({
    privateKey,
    publicKey,
    keyId,
    publicKeyX: jwk.x,
    publicKeyJwk: Object.freeze({ kty: 'OKP', crv: 'Ed25519', x: jwk.x }),
  });
}

export function createWakeRelay({
  signingKey = createRelaySigningKey(),
  deviceRegistry,
  pollWaitMs = 25_000,
  heartbeatMs = 25_000,
  now = Date.now,
} = {}) {
  if (!deviceRegistry) throw new TypeError('deviceRegistry is required');
  // `${tenantId}:${deviceId}` -> [{ id, seatId, provider, messageId, threadId, correlationId, acked, createdAt }]
  const recordsByDevice = new Map();
  const waiters = new Map(); // `${tenantId}:${deviceId}` -> [resolveFn]
  const subscribers = new Map(); // `${tenantId}:${deviceId}` -> Set<{ res, cursors, close }>

  function listFor(map, key) {
    let arr = map.get(key);
    if (!arr) { arr = []; map.set(key, arr); }
    return arr;
  }

  function subscriberSetFor(key) {
    let set = subscribers.get(key);
    if (!set) { set = new Set(); subscribers.set(key, set); }
    return set;
  }

  function mintEnvelopeForRecord(rec) {
    const claims = buildWakeClaims({
      tenantId: rec.tenantId,
      deviceId: rec.deviceId,
      seatId: rec.seatId,
      provider: rec.provider,
      messageId: rec.messageId,
      threadId: rec.threadId,
      correlationId: rec.correlationId,
      iat: Math.floor(now() / 1000),
    });
    const envelope = signWakeEnvelope(signingKey, claims);
    rec.lastEnvelopeId = claims.envelopeId;
    rec.issuedEnvelopeIds.add(claims.envelopeId);
    return envelope;
  }

  function writeSseWake(res, envelope) {
    if (res.writableEnded || res.destroyed) return false;
    try {
      res.write(`event: wake\ndata: ${JSON.stringify(envelope)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Queue a Scribe event as a wake target for an enrolled device.
   * Strips anything outside the minimal metadata contract.
   */
  function enqueueScribeEvent({ tenantId, deviceId, seatId, provider, messageId, threadId = null, correlationId = null }) {
    const key = `${tenantId}:${deviceId}`;
    const list = listFor(recordsByDevice, key);
    const existing = list.find((r) => r.seatId === seatId && r.messageId === Number(messageId));
    if (existing) return existing;
    const rec = {
      tenantId,
      deviceId,
      seatId,
      provider,
      messageId: Number(messageId),
      threadId: threadId == null ? null : Number(threadId),
      correlationId: correlationId || `corr_${createHash('sha256').update(`${tenantId}:${deviceId}:${seatId}:${messageId}`).digest('hex').slice(0, 16)}`,
      issuedEnvelopeIds: new Set(),
      lastEnvelopeId: null,
      acked: false,
      ackedAt: null,
      ackStatus: null,
      ackedEnvelopeId: null,
      duplicateAckCount: 0,
      createdAt: now(),
    };
    list.push(rec);
    // Push immediately to active outbound SSE event subscribers for this device.
    const subs = subscribers.get(key);
    if (subs && subs.size > 0) {
      for (const sub of [...subs]) {
        const seatCursor = Number(sub.cursors?.[rec.seatId] || 0);
        if (rec.messageId <= seatCursor) continue;
        const envelope = mintEnvelopeForRecord(rec);
        if (!writeSseWake(sub.res, envelope)) {
          sub.close();
        }
      }
    }
    const ws = listFor(waiters, key);
    while (ws.length) {
      const fn = ws.shift();
      try { fn(); } catch {}
    }
    return rec;
  }

  function buildSignedEnvelopesForDevice(tenantId, deviceId, cursors = {}) {
    const key = `${tenantId}:${deviceId}`;
    const list = recordsByDevice.get(key) || [];
    const out = [];
    for (const rec of list) {
      if (rec.acked) continue;
      const seatCursor = Number(cursors?.[rec.seatId] || 0);
      if (rec.messageId <= seatCursor) continue;
      out.push(mintEnvelopeForRecord(rec));
    }
    return out;
  }

  async function waitForEnvelopes({ tenantId, deviceId, cursors = {}, signal = null, waitMs = pollWaitMs } = {}) {
    const immediate = buildSignedEnvelopesForDevice(tenantId, deviceId, cursors);
    if (immediate.length || waitMs <= 0) return immediate;
    const key = `${tenantId}:${deviceId}`;
    await new Promise((resolveWait) => {
      const ws = listFor(waiters, key);
      const done = () => {
        const idx = ws.indexOf(done);
        if (idx >= 0) ws.splice(idx, 1);
        clearTimeout(t);
        resolveWait();
      };
      ws.push(done);
      const t = setTimeout(done, waitMs);
      signal?.addEventListener?.('abort', done, { once: true });
    });
    return buildSignedEnvelopesForDevice(tenantId, deviceId, cursors);
  }

  function recordAck({ tenantId, deviceId, seatId, messageId, envelopeId, status = 'read' }) {
    const key = `${tenantId}:${deviceId}`;
    const list = recordsByDevice.get(key) || [];
    let hit = null;
    if (envelopeId) {
      hit = list.find((r) => r.issuedEnvelopeIds?.has(envelopeId) || r.lastEnvelopeId === envelopeId) || null;
      if (hit) {
        if ((seatId && hit.seatId !== seatId) || (messageId != null && Number(messageId) !== hit.messageId)) {
          return { accepted: false, status: 409, reason: 'ack-mismatch' };
        }
      } else if (seatId && messageId != null) {
        const byTarget = list.find((r) => r.seatId === seatId && r.messageId === Number(messageId)) || null;
        if (byTarget && byTarget.issuedEnvelopeIds.size === 0) {
          hit = byTarget;
        } else if (byTarget) {
          return { accepted: false, status: 409, reason: 'ack-envelope-mismatch' };
        }
      }
    } else if (seatId && messageId != null) {
      hit = list.find((r) => r.seatId === seatId && r.messageId === Number(messageId)) || null;
    }
    if (!hit) return { accepted: false, status: 404, reason: 'wake-not-found' };
    if (hit.acked) {
      hit.duplicateAckCount = (hit.duplicateAckCount || 0) + 1;
      return { accepted: true, duplicate: true, status: 200 };
    }
    hit.acked = true;
    hit.ackedAt = now();
    hit.ackStatus = String(status).slice(0, 32);
    hit.ackedEnvelopeId = envelopeId || hit.lastEnvelopeId || null;
    return { accepted: true, duplicate: false, status: 200 };
  }

  /**
   * Zero-dependency Node HTTP handler mounting:
   *   GET  /wake/v1/keys   (public relay Ed25519 key for pinning)
   *   GET  /wake/v1/events (mutual device-auth SSE outbound event subscription)
   *   POST /wake/v1/poll   (mutual device-auth long-poll fallback returning signed envelopes)
   *   POST /wake/v1/ack    (mutual device-auth ACK after Spoke confirms read/reply)
   * Works directly with `http.createServer(relay.handleRequest)` or Express `app.use(relay.createRouter())`.
   */
  async function authenticateRequest(req, expectedPath, rawBody = null) {
    const tenantId = String(req.headers['x-helmian-tenant'] || '');
    const deviceId = String(req.headers['x-helmian-device'] || '');
    const rawAuth = String(req.headers['x-helmian-device-auth'] || '');
    if (!tenantId || !deviceId || !rawAuth) {
      return { ok: false, status: 401, error: 'missing device authentication headers' };
    }
    let assertion;
    try { assertion = JSON.parse(rawAuth); }
    catch { return { ok: false, status: 401, error: 'invalid device authentication' }; }
    const check = await deviceRegistry.verifyAssertion({
      tenantId,
      deviceId,
      assertion,
      method: req.method,
      path: expectedPath,
      bodyHash: rawBody == null ? null : sha256Hex(rawBody),
    });
    if (!check.ok) return { ok: false, status: check.status || 401, error: check.error };
    return { ok: true, identity: { tenantId, deviceId, keyId: check.device.keyId } };
  }

  function parseCursorsFromRequest(req, parsedUrl) {
    const raw = req.headers['x-helmian-cursors'] || parsedUrl.searchParams.get('cursors') || '';
    if (!raw) return {};
    try {
      const obj = JSON.parse(String(raw));
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch {
      return {};
    }
  }

  async function handleRequest(req, res) {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = parsedUrl.pathname;
    if (req.method === 'GET' && pathname === '/wake/v1/keys') {
      sendJson(res, 200, { alg: 'Ed25519', keyId: signingKey.keyId, publicKeyJwk: signingKey.publicKeyJwk });
      return true;
    }
    if (req.method === 'GET' && pathname === '/wake/v1/events') {
      const auth = await authenticateRequest(req, '/wake/v1/events', null);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error });
        return true;
      }
      const key = `${auth.identity.tenantId}:${auth.identity.deviceId}`;
      const cursors = parseCursorsFromRequest(req, parsedUrl);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write(': connected\n\n');
      const set = subscriberSetFor(key);
      let hb = null;
      const sub = {
        res,
        cursors,
        close() {
          if (hb) { clearInterval(hb); hb = null; }
          set.delete(sub);
          if (set.size === 0) subscribers.delete(key);
        },
      };
      set.add(sub);
      // Replay any unacked envelopes above cursor immediately upon subscribe.
      const pending = buildSignedEnvelopesForDevice(auth.identity.tenantId, auth.identity.deviceId, cursors);
      for (const env of pending) {
        if (!writeSseWake(res, env)) {
          sub.close();
          return true;
        }
      }
      if (heartbeatMs > 0) {
        hb = setInterval(() => {
          if (res.writableEnded || res.destroyed) { sub.close(); return; }
          try { res.write(': keepalive\n\n'); } catch { sub.close(); }
        }, heartbeatMs);
        hb.unref?.();
      }
      req.on('close', () => sub.close());
      res.on('close', () => sub.close());
      return true;
    }
    if (req.method === 'POST' && (pathname === '/wake/v1/poll' || pathname === '/wake/v1/ack')) {
      let rawBody;
      let parsedBody;
      try {
        rawBody = await readRawBody(req);
        parsedBody = rawBody ? JSON.parse(rawBody) : {};
      } catch (err) {
        sendJson(res, err?.status || 400, { error: err?.status === 413 ? 'payload too large' : 'invalid JSON body' });
        return true;
      }
      const auth = await authenticateRequest(req, pathname, rawBody);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error });
        return true;
      }
      if (pathname === '/wake/v1/poll') {
        const ctrl = new AbortController();
        res.on('close', () => ctrl.abort());
        const envelopes = await waitForEnvelopes({
          tenantId: auth.identity.tenantId,
          deviceId: auth.identity.deviceId,
          cursors: parsedBody?.cursors || {},
          signal: ctrl.signal,
        });
        sendJson(res, 200, { envelopes });
        return true;
      }
      const ackRes = recordAck({
        tenantId: auth.identity.tenantId,
        deviceId: auth.identity.deviceId,
        seatId: parsedBody?.seatId,
        messageId: parsedBody?.messageId,
        envelopeId: parsedBody?.envelopeId,
        status: parsedBody?.status,
      });
      sendJson(res, ackRes.status || (ackRes.accepted ? 200 : 404), {
        accepted: ackRes.accepted,
        duplicate: Boolean(ackRes.duplicate),
        ...(ackRes.reason ? { reason: ackRes.reason } : {}),
      });
      return true;
    }
    return false;
  }

  function createRouter() {
    return (req, res, next) => {
      handleRequest(req, res).then((handled) => {
        if (!handled) {
          if (typeof next === 'function') next();
          else sendJson(res, 404, { error: 'not found' });
        }
      }).catch((err) => {
        if (typeof next === 'function') next(err);
        else sendJson(res, 500, { error: 'internal error' });
      });
    };
  }

  return {
    signingKey,
    enqueueScribeEvent,
    waitForEnvelopes,
    recordAck,
    handleRequest,
    createRouter,
    getRecord(tenantId, deviceId, seatId, messageId) {
      const list = recordsByDevice.get(`${tenantId}:${deviceId}`) || [];
      const hit = list.find((r) => r.seatId === seatId && r.messageId === Number(messageId));
      return hit ? { ...hit, issuedEnvelopeIds: [...hit.issuedEnvelopeIds] } : null;
    },
    pendingCount(tenantId, deviceId) {
      const list = recordsByDevice.get(`${tenantId}:${deviceId}`) || [];
      return list.filter((r) => !r.acked).length;
    },
    subscriberCount(tenantId, deviceId) {
      const set = subscribers.get(`${tenantId}:${deviceId}`);
      return set ? set.size : 0;
    },
    closeAllSubscribers() {
      for (const set of [...subscribers.values()]) {
        for (const sub of [...set]) {
          sub.close();
          try { sub.res.end(); } catch {}
        }
      }
    },
  };
}
