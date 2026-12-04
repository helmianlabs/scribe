// Commercial AutoNudge signed wake envelope & mutual device-auth contract.
// Shared between Helmian/Scribe relay and local Spoke (zero external deps).
//
// Core security invariants:
// 1. Scribe is source of work, NEVER executable command transport.
// 2. Wake envelopes carry ONLY minimal metadata (tenant, device, seat, provider,
//    message/thread ids, issued/expiry, nonce, capability, actionHash, correlationId).
//    Prompts, letter bodies, shell commands, and secrets are FORBIDDEN.
// 3. Capability separation: a wake envelope may ONLY carry capability 'wake.read'.
//    Wake NEVER grants act/write/exec authority.

import { createHash, createPublicKey, randomBytes, randomUUID, sign, verify } from 'node:crypto';
import { canonicalJson, publicKeyFromX, redactSecrets, sha256Hex } from './protocol.mjs';

export { canonicalJson, publicKeyFromX, redactSecrets, sha256Hex };

export const WAKE_ENVELOPE_AUDIENCE = 'helmian-autonudge-wake-v1';
export const DEVICE_AUTH_AUDIENCE = 'helmian-spoke-device-auth-v1';
export const WAKE_CAPABILITY = 'wake.read';
export const MAX_WAKE_TTL_SECONDS = 300;
export const MAX_CLOCK_SKEW_SECONDS = 30;
export const MAX_DEVICE_ASSERTION_TTL_SECONDS = 120;
export const MAX_WAKE_ENVELOPE_BYTES = 2048;
// Troy's ruling (Dec 4 2026): the knock carries the letter number, subject and sender.
// The subject is allowed as a short plain string; it is never typed into a page or a command.
export const MAX_WAKE_SUBJECT_CHARS = 200;

export const ALLOWED_WAKE_PROVIDERS = Object.freeze([
  'browser',
  'desktop',
  'openwebui',
  'api-openrouter',
  'api-cloudflare',
  'api-nvidia',
]);

// Fields that MUST NEVER appear in a wake envelope (blocks relay compromise /
// command injection / secret leakage / context-bloat preloading of messages,
// history, or tool catalogs through wake transport).
export const FORBIDDEN_WAKE_FIELDS = Object.freeze([
  'prompt',
  'body',
  'message',
  'messages',
  'history',
  'transcript',
  'context',
  'tools',
  'toolCatalog',
  'tool_catalog',
  'catalog',
  'systemPrompt',
  'system_prompt',
  'content',
  'command',
  'cmd',
  'shell',
  'args',
  'argv',
  'script',
  'code',
  'secret',
  'token',
  'apiKey',
  'api_key',
  'password',
  'authorization',
  'env',
]);

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$/;
const SEAT_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const NONCE_RE = /^[A-Za-z0-9._~-]{16,128}$/;

function toBase64Url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function fromBase64Url(str) {
  return Buffer.from(String(str), 'base64url');
}

export function keyIdFromPublicKeyX(x) {
  return createHash('sha256').update(String(x), 'utf8').digest('hex').slice(0, 16);
}

export function normalizePositiveInt(value, field) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new TypeError(`${field} must be a positive integer`);
  return n;
}

function assertValidId(value, field, re = ID_RE) {
  const s = String(value ?? '');
  if (!re.test(s)) throw new TypeError(`${field} has invalid format`);
  return s;
}

export function findForbiddenFields(obj) {
  if (!obj || typeof obj !== 'object') return [];
  const hits = [];
  for (const key of Object.keys(obj)) {
    const low = key.toLowerCase();
    if (FORBIDDEN_WAKE_FIELDS.some((f) => f.toLowerCase() === low)) hits.push(key);
  }
  return hits;
}

/**
 * Canonical actionHash binding the exact wake target and read-only capability.
 * Neither relay nor proxy can mutate tenant/device/seat/provider/messageId/capability
 * without invalidating both actionHash and the Ed25519 signature.
 */
export function wakeActionHash(claims) {
  return sha256Hex(canonicalJson({
    capability: String(claims.capability),
    deviceId: String(claims.deviceId),
    messageId: Number(claims.messageId),
    provider: String(claims.provider),
    seatId: String(claims.seatId),
    tenantId: String(claims.tenantId),
    threadId: claims.threadId == null ? null : Number(claims.threadId),
    // Troy ruling Dec 4: when the knock carries the sender and subject, the relay binds them into the hash too.
    ...(claims.from != null ? { from: String(claims.from) } : {}),
    ...(claims.subject != null ? { subject: String(claims.subject) } : {}),
  }));
}

export function buildWakeClaims({
  tenantId,
  deviceId,
  seatId,
  provider,
  messageId,
  threadId = null,
  envelopeId = `wake_${randomUUID()}`,
  correlationId = `corr_${randomUUID()}`,
  nonce = randomBytes(24).toString('base64url'),
  capability = WAKE_CAPABILITY,
  iat = Math.floor(Date.now() / 1000),
  ttlSeconds = 120,
} = {}) {
  const tId = assertValidId(tenantId, 'tenantId');
  const dId = assertValidId(deviceId, 'deviceId');
  const sId = assertValidId(seatId, 'seatId', SEAT_RE);
  if (!ALLOWED_WAKE_PROVIDERS.includes(provider)) {
    throw new TypeError(`unsupported wake provider: ${String(provider)}`);
  }
  const mId = normalizePositiveInt(messageId, 'messageId');
  const thId = threadId == null ? null : normalizePositiveInt(threadId, 'threadId');
  if (capability !== WAKE_CAPABILITY) {
    throw new TypeError(`wake capability must be ${WAKE_CAPABILITY}`);
  }
  const eId = assertValidId(envelopeId, 'envelopeId');
  const cId = assertValidId(correlationId, 'correlationId');
  const n = assertValidId(nonce, 'nonce', NONCE_RE);
  const issued = normalizePositiveInt(iat, 'iat');
  const ttl = normalizePositiveInt(ttlSeconds, 'ttlSeconds');
  if (ttl > MAX_WAKE_TTL_SECONDS) throw new TypeError(`ttlSeconds exceeds max ${MAX_WAKE_TTL_SECONDS}`);

  const base = {
    aud: WAKE_ENVELOPE_AUDIENCE,
    envelopeId: eId,
    correlationId: cId,
    tenantId: tId,
    deviceId: dId,
    seatId: sId,
    provider,
    messageId: mId,
    threadId: thId,
    iat: issued,
    exp: issued + ttl,
    nonce: n,
    capability: WAKE_CAPABILITY,
  };
  return Object.freeze({ ...base, actionHash: wakeActionHash(base) });
}

/**
 * Sign a wake envelope with the relay's Ed25519 private key.
 * @param {{ privateKey: import('node:crypto').KeyObject, keyId: string }} signingKey
 * @param {object} claimsInput
 */
export function signWakeEnvelope(signingKey, claimsInput) {
  if (!signingKey?.privateKey || !signingKey?.keyId) {
    throw new TypeError('signingKey with privateKey and keyId is required');
  }
  const forbidden = findForbiddenFields(claimsInput);
  if (forbidden.length) {
    throw new TypeError(`forbidden fields in wake envelope: ${forbidden.join(', ')}`);
  }
  const claims = claimsInput.actionHash ? claimsInput : buildWakeClaims(claimsInput);
  const rawJson = canonicalJson(claims);
  if (Buffer.byteLength(rawJson, 'utf8') > MAX_WAKE_ENVELOPE_BYTES) {
    throw new TypeError(`wake envelope exceeds ${MAX_WAKE_ENVELOPE_BYTES} byte cap`);
  }
  const payload = toBase64Url(Buffer.from(rawJson, 'utf8'));
  const signature = toBase64Url(sign(null, Buffer.from(payload, 'utf8'), signingKey.privateKey));
  return Object.freeze({ payload, signature, keyId: String(signingKey.keyId) });
}

/**
 * Fail-closed verification of a wake envelope on the Spoke (or Guard extension).
 * Checks signature, keyId pin, audience, forbidden fields, capability isolation,
 * actionHash integrity, issued/expiry window, nonce format, and tenant/device/seat binding.
 */
export function verifyWakeEnvelope({
  publicKeyX,
  expectedKeyId = null,
  envelope,
  expectedTenantId,
  expectedDeviceId,
  allowedSeats = null,
  now = Date.now(),
} = {}) {
  try {
    if (!publicKeyX || typeof publicKeyX !== 'string') {
      return { ok: false, code: 'no-pinned-key', error: 'no pinned relay signing key' };
    }
    if (!envelope || typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string' || typeof envelope.keyId !== 'string') {
      return { ok: false, code: 'malformed-envelope', error: 'malformed wake envelope' };
    }
    if (Buffer.byteLength(envelope.payload, 'utf8') > MAX_WAKE_ENVELOPE_BYTES * 2) {
      return { ok: false, code: 'envelope-too-large', error: `wake envelope exceeds ${MAX_WAKE_ENVELOPE_BYTES} byte cap` };
    }
    if (expectedKeyId && envelope.keyId !== expectedKeyId) {
      return { ok: false, code: 'key-id-mismatch', error: 'envelope keyId does not match pinned relay key' };
    }
    const derivedKeyId = keyIdFromPublicKeyX(publicKeyX);
    if (envelope.keyId !== derivedKeyId) {
      return { ok: false, code: 'key-id-mismatch', error: 'envelope keyId does not match public key' };
    }
    const pubKey = publicKeyFromX(publicKeyX);
    const sigOk = verify(null, Buffer.from(envelope.payload, 'utf8'), pubKey, fromBase64Url(envelope.signature));
    if (!sigOk) {
      return { ok: false, code: 'bad-signature', error: 'wake envelope signature verification failed' };
    }
    const decodedBuf = fromBase64Url(envelope.payload);
    if (decodedBuf.byteLength > MAX_WAKE_ENVELOPE_BYTES) {
      return { ok: false, code: 'envelope-too-large', error: `wake claims exceed ${MAX_WAKE_ENVELOPE_BYTES} byte cap` };
    }
    const claims = JSON.parse(decodedBuf.toString('utf8'));
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
      return { ok: false, code: 'malformed-claims', error: 'wake claims must be an object' };
    }
    const forbidden = findForbiddenFields(claims);
    if (forbidden.length) {
      return { ok: false, code: 'forbidden-fields', error: `wake envelope carries forbidden fields: ${forbidden.join(', ')}` };
    }
    if (claims.subject != null && (typeof claims.subject !== 'string' || claims.subject.length > MAX_WAKE_SUBJECT_CHARS || /[\u0000-\u001f\u007f]/.test(claims.subject))) {
      return { ok: false, code: 'invalid-subject', error: `subject must be a plain string of at most ${MAX_WAKE_SUBJECT_CHARS} characters` };
    }
    if (claims.from != null && !SEAT_RE.test(String(claims.from))) {
      return { ok: false, code: 'invalid-from', error: 'from must be a Scribe agent name' };
    }
    if (claims.aud !== WAKE_ENVELOPE_AUDIENCE) {
      return { ok: false, code: 'wrong-audience', error: 'wrong wake envelope audience' };
    }
    if (claims.capability !== WAKE_CAPABILITY) {
      return { ok: false, code: 'capability-escalation', error: `wake capability must be ${WAKE_CAPABILITY}, got ${String(claims.capability)}` };
    }
    if (!ID_RE.test(String(claims.envelopeId || ''))) {
      return { ok: false, code: 'invalid-envelope-id', error: 'invalid envelopeId' };
    }
    if (!ID_RE.test(String(claims.correlationId || ''))) {
      return { ok: false, code: 'invalid-correlation-id', error: 'invalid correlationId' };
    }
    if (!NONCE_RE.test(String(claims.nonce || ''))) {
      return { ok: false, code: 'invalid-nonce', error: 'invalid nonce format' };
    }
    if (!SEAT_RE.test(String(claims.seatId || ''))) {
      return { ok: false, code: 'invalid-seat', error: 'invalid seatId' };
    }
    if (!ALLOWED_WAKE_PROVIDERS.includes(claims.provider)) {
      return { ok: false, code: 'invalid-provider', error: `unsupported provider ${String(claims.provider)}` };
    }
    if (!Number.isSafeInteger(claims.messageId) || claims.messageId < 1) {
      return { ok: false, code: 'invalid-message-id', error: 'invalid messageId' };
    }
    if (claims.threadId != null && (!Number.isSafeInteger(claims.threadId) || claims.threadId < 1)) {
      return { ok: false, code: 'invalid-thread-id', error: 'invalid threadId' };
    }
    if (typeof claims.iat !== 'number' || typeof claims.exp !== 'number' || !Number.isFinite(claims.iat) || !Number.isFinite(claims.exp)) {
      return { ok: false, code: 'invalid-timestamps', error: 'invalid iat/exp timestamps' };
    }
    const nowSec = now / 1000;
    if (claims.exp <= claims.iat || (claims.exp - claims.iat) > MAX_WAKE_TTL_SECONDS) {
      return { ok: false, code: 'invalid-ttl', error: 'wake envelope TTL out of bounds' };
    }
    if (claims.iat > nowSec + MAX_CLOCK_SKEW_SECONDS) {
      return { ok: false, code: 'future-iat', error: 'wake envelope issued in the future' };
    }
    if (claims.exp <= nowSec) {
      return { ok: false, code: 'expired', error: 'wake envelope has expired' };
    }
    if (expectedTenantId && claims.tenantId !== expectedTenantId) {
      return { ok: false, code: 'tenant-mismatch', error: 'wake envelope tenantId mismatch' };
    }
    if (expectedDeviceId && claims.deviceId !== expectedDeviceId) {
      return { ok: false, code: 'device-mismatch', error: 'wake envelope deviceId mismatch' };
    }
    if (Array.isArray(allowedSeats) && !allowedSeats.includes(claims.seatId)) {
      return { ok: false, code: 'seat-not-allowed', error: `seat ${claims.seatId} is not in allowlist` };
    }
    const expectedHash = wakeActionHash(claims);
    if (claims.actionHash !== expectedHash) {
      return { ok: false, code: 'action-hash-mismatch', error: 'wake actionHash mismatch' };
    }
    return { ok: true, claims: Object.freeze({ ...claims }) };
  } catch (err) {
    return { ok: false, code: 'verification-error', error: `unverifiable wake envelope: ${err.message}` };
  }
}

/**
 * App-layer mutual authentication: Spoke signs outbound relay requests with its
 * enrolled Ed25519 device key. Relay verifies against the enrolled public key
 * and checks revocation status before accepting poll/stream/ack traffic.
 */
export function signDeviceAssertion(privateKey, {
  tenantId,
  deviceId,
  keyId,
  method,
  path,
  bodyHash = null,
  nonce = randomBytes(16).toString('base64url'),
  iat = Math.floor(Date.now() / 1000),
  ttlSeconds = 60,
} = {}) {
  const claims = {
    aud: DEVICE_AUTH_AUDIENCE,
    tenantId: assertValidId(tenantId, 'tenantId'),
    deviceId: assertValidId(deviceId, 'deviceId'),
    keyId: assertValidId(keyId, 'keyId'),
    method: String(method || 'POST').toUpperCase(),
    path: String(path || '/'),
    ...(bodyHash ? { bodyHash: String(bodyHash) } : {}),
    nonce: assertValidId(nonce, 'nonce', NONCE_RE),
    iat: normalizePositiveInt(iat, 'iat'),
    exp: normalizePositiveInt(iat, 'iat') + Math.min(normalizePositiveInt(ttlSeconds, 'ttlSeconds'), MAX_DEVICE_ASSERTION_TTL_SECONDS),
  };
  const payload = toBase64Url(Buffer.from(canonicalJson(claims), 'utf8'));
  const signature = toBase64Url(sign(null, Buffer.from(payload, 'utf8'), privateKey));
  return Object.freeze({ payload, signature, keyId: claims.keyId });
}

export function verifyDeviceAssertion({
  publicKeyX,
  assertion,
  expectedTenantId = null,
  expectedDeviceId = null,
  expectedMethod = null,
  expectedPath = null,
  expectedBodyHash = null,
  now = Date.now(),
} = {}) {
  try {
    if (!publicKeyX || !assertion || typeof assertion.payload !== 'string' || typeof assertion.signature !== 'string') {
      return { ok: false, error: 'malformed device assertion' };
    }
    const pubKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKeyX }, format: 'jwk' });
    const good = verify(null, Buffer.from(assertion.payload, 'utf8'), pubKey, fromBase64Url(assertion.signature));
    if (!good) return { ok: false, error: 'bad device signature' };
    const claims = JSON.parse(fromBase64Url(assertion.payload).toString('utf8'));
    if (claims.aud !== DEVICE_AUTH_AUDIENCE) return { ok: false, error: 'wrong assertion audience' };
    if (claims.keyId !== keyIdFromPublicKeyX(publicKeyX)) return { ok: false, error: 'device keyId mismatch' };
    const nowSec = now / 1000;
    if (typeof claims.iat !== 'number' || typeof claims.exp !== 'number') return { ok: false, error: 'invalid timestamps' };
    if (claims.exp <= claims.iat || (claims.exp - claims.iat) > MAX_DEVICE_ASSERTION_TTL_SECONDS) return { ok: false, error: 'invalid assertion ttl' };
    if (claims.iat > nowSec + MAX_CLOCK_SKEW_SECONDS) return { ok: false, error: 'assertion issued in future' };
    if (claims.exp <= nowSec) return { ok: false, error: 'device assertion expired' };
    if (expectedTenantId && claims.tenantId !== expectedTenantId) return { ok: false, error: 'tenant mismatch' };
    if (expectedDeviceId && claims.deviceId !== expectedDeviceId) return { ok: false, error: 'device mismatch' };
    if (expectedMethod && claims.method !== String(expectedMethod).toUpperCase()) return { ok: false, error: 'method mismatch' };
    if (expectedPath && claims.path !== expectedPath) return { ok: false, error: 'path mismatch' };
    if (expectedBodyHash && claims.bodyHash !== expectedBodyHash) return { ok: false, error: 'bodyHash mismatch' };
    return { ok: true, claims };
  } catch (err) {
    return { ok: false, error: `unverifiable device assertion: ${err.message}` };
  }
}
