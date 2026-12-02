// Production Wake Relay bootstrap for Scribe Door.
//
// Persists:
//   - `${wakeDir}/relay-signing-key.json` (Ed25519 signing keypair, mode 0600,
//     so pinned keyId + publicKeyJwk remain stable across container restarts)
//   - `${wakeDir}/devices.json` (enrolled Spoke public keys; auto-reloads on mtime change)
//   - `${wakeDir}/targets.json` (recipient seat -> device/provider wake routing;
//     auto-reloads on mtime change)

import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createWakeRelay } from '../../spoke/hands-mcp/src/wake-relay.mjs';
import { keyIdFromPublicKeyX } from '../../spoke/hands-mcp/src/shared/wake-protocol.mjs';
import { createDeviceRegistry } from '../../spoke/src/autonudge/device-identity.mjs';

export function loadOrCreateRelaySigningKey(keyFile) {
  if (existsSync(keyFile)) {
    const raw = JSON.parse(readFileSync(keyFile, 'utf8'));
    if (!raw?.privateKeyPem || !raw?.publicKeyJwk?.x) {
      throw new Error(`invalid wake relay signing key file: ${keyFile}`);
    }
    const privateKey = createPrivateKey(raw.privateKeyPem);
    const publicKey = createPublicKey(privateKey);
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
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const keyId = keyIdFromPublicKeyX(jwk.x);
  const publicKeyJwk = Object.freeze({ kty: 'OKP', crv: 'Ed25519', x: jwk.x });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  const tmp = `${keyFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({
    version: 1,
    alg: 'Ed25519',
    keyId,
    publicKeyJwk,
    privateKeyPem,
    createdAt: new Date().toISOString(),
  }, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, keyFile);
  return Object.freeze({
    privateKey,
    publicKey,
    keyId,
    publicKeyX: jwk.x,
    publicKeyJwk,
  });
}

function createReloadingDeviceRegistry(devicesFile) {
  let cachedMtimeMs = -1;
  let registry = createDeviceRegistry({ storePath: devicesFile });

  function currentMtime() {
    try { return statSync(devicesFile).mtimeMs; } catch { return -1; }
  }

  function ensureFresh() {
    const mtime = currentMtime();
    if (mtime !== cachedMtimeMs) {
      cachedMtimeMs = mtime;
      registry = createDeviceRegistry({ storePath: devicesFile });
    }
    return registry;
  }

  return {
    enroll: (args) => ensureFresh().enroll(args),
    rotate: (args) => ensureFresh().rotate(args),
    revoke: (args) => ensureFresh().revoke(args),
    get: (tenantId, deviceId) => ensureFresh().get(tenantId, deviceId),
    verifyAssertion: (args) => ensureFresh().verifyAssertion(args),
  };
}

function createReloadingTargetResolver(targetsFile) {
  let cachedMtimeMs = -1;
  let cachedTargets = [];

  function loadTargets() {
    let mtime = -1;
    try { mtime = statSync(targetsFile).mtimeMs; } catch {
      cachedMtimeMs = -1;
      cachedTargets = [];
      return cachedTargets;
    }
    if (mtime === cachedMtimeMs) return cachedTargets;
    try {
      const parsed = JSON.parse(readFileSync(targetsFile, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.targets) ? parsed.targets : []);
      cachedTargets = list.filter((t) => t && t.tenantId && t.deviceId && t.seatId && t.provider);
      cachedMtimeMs = mtime;
    } catch (err) {
      console.error('door: wake targets load failed:', err?.message || err);
    }
    return cachedTargets;
  }

  return function resolveWakeTargets() {
    return loadTargets();
  };
}

export function bootstrapWakeRelay({ config }) {
  const wakeDir = config.wakeRelayDir || join(config.stateDir || '/data', 'wake-relay');
  mkdirSync(wakeDir, { recursive: true, mode: 0o700 });
  const signingKey = loadOrCreateRelaySigningKey(join(wakeDir, 'relay-signing-key.json'));
  const devicesFile = join(wakeDir, 'devices.json');
  const targetsFile = join(wakeDir, 'targets.json');
  const deviceRegistry = createReloadingDeviceRegistry(devicesFile);
  const resolveWakeTargets = createReloadingTargetResolver(targetsFile);
  const wakeRelay = createWakeRelay({ signingKey, deviceRegistry });
  return { wakeRelay, resolveWakeTargets, wakeDir, devicesFile, targetsFile };
}
