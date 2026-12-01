// Per-device Ed25519 enrollment, OS-protected private key storage (Windows DPAPI
// CurrentUser + explicit user-only SID DACL on Win32; 0o600 on POSIX), key
// rotation, and relay-side device identity & revocation registry.

import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  keyIdFromPublicKeyX,
  signDeviceAssertion,
  verifyDeviceAssertion,
} from '../../hands-mcp/src/shared/wake-protocol.mjs';

const DPAPI_PROTECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$ms = New-Object System.IO.MemoryStream
[Console]::OpenStandardInput().CopyTo($ms)
$plain = $ms.ToArray()
try {
  $enc = [System.Security.Cryptography.ProtectedData]::Protect(
    $plain, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  [Console]::OpenStandardOutput().Write($enc, 0, $enc.Length)
} finally {
  if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
}
`;

const DPAPI_UNPROTECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$ms = New-Object System.IO.MemoryStream
[Console]::OpenStandardInput().CopyTo($ms)
$enc = $ms.ToArray()
$plain = $null
try {
  $plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  [Console]::OpenStandardOutput().Write($plain, 0, $plain.Length)
} finally {
  if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
}
`;

const RESTRICT_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ms = New-Object System.IO.MemoryStream
[Console]::OpenStandardInput().CopyTo($ms)
$targetPath = [Text.Encoding]::UTF8.GetString($ms.ToArray())
$item = Get-Item -LiteralPath $targetPath
$current = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
if ($item.PSIsContainer) {
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $inh = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
} else {
  $acl = New-Object Security.AccessControl.FileSecurity
  $inh = [Security.AccessControl.InheritanceFlags]::None
}
$acl.SetOwner($current)
$acl.SetAccessRuleProtection($true, $false)
foreach ($sid in @($current, $system)) {
  $rule = New-Object Security.AccessControl.FileSystemAccessRule(
    $sid,
    [Security.AccessControl.FileSystemRights]::FullControl,
    $inh,
    [Security.AccessControl.PropagationFlags]::None,
    [Security.AccessControl.AccessControlType]::Allow
  )
  [void]$acl.AddAccessRule($rule)
}
$item.SetAccessControl($acl)
`;

function runPsBytes(script, input, label) {
  if (process.platform !== 'win32') throw new Error(`${label} requires win32`);
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const buf = Buffer.from(input);
  let res;
  try {
    res = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      input: buf,
      encoding: null,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
  } finally {
    buf.fill(0);
  }
  if (res.error) throw new Error(`${label}: ${res.error.message}`);
  if (res.status !== 0) {
    const err = Buffer.from(res.stderr || []).toString('utf8').trim().slice(-1000);
    throw new Error(`${label} exited ${res.status}${err ? `: ${err}` : ''}`);
  }
  return Buffer.from(res.stdout);
}

export function defaultOsSecretProtector({ platformName = process.platform } = {}) {
  if (platformName === 'win32') {
    return {
      scheme: 'windows-dpapi-current-user',
      protect: (plainBytes) => runPsBytes(DPAPI_PROTECT_SCRIPT, plainBytes, 'DPAPI protect'),
      unprotect: (cipherBytes) => runPsBytes(DPAPI_UNPROTECT_SCRIPT, cipherBytes, 'DPAPI unprotect'),
      restrictPath: (targetPath) => runPsBytes(RESTRICT_ACL_SCRIPT, Buffer.from(resolve(targetPath), 'utf8'), 'ACL restrict'),
    };
  }
  return {
    scheme: 'posix-0600',
    protect: (plainBytes) => Buffer.from(plainBytes),
    unprotect: (cipherBytes) => Buffer.from(cipherBytes),
    restrictPath: () => {},
  };
}

function mintEd25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const keyId = keyIdFromPublicKeyX(jwk.x);
  const privateDer = privateKey.export({ type: 'pkcs8', format: 'der' });
  return {
    keyId,
    publicKeyJwk: Object.freeze({ kty: 'OKP', crv: 'Ed25519', x: jwk.x }),
    privateDer,
    privateKey,
  };
}

async function writeProtectedJson(filePath, obj, restrictPath) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(obj, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, filePath);
  try { restrictPath?.(dirname(filePath)); } catch {}
  try { restrictPath?.(filePath); } catch {}
}

/**
 * Enroll (or rotate) a Spoke device identity on this machine.
 * Private key is protected via OS storage (Windows DPAPI CurrentUser + strict SID ACL).
 * Returns ONLY public enrollment metadata for relay registration.
 */
export async function enrollDeviceIdentity({
  tenantId,
  deviceId,
  storePath,
  protector = defaultOsSecretProtector(),
  now = Date.now,
} = {}) {
  if (!tenantId || !deviceId || !storePath) {
    throw new TypeError('tenantId, deviceId, and storePath are required');
  }
  const { keyId, publicKeyJwk, privateDer } = mintEd25519Keypair();
  let protectedBytes;
  try {
    protectedBytes = protector.protect(privateDer);
  } finally {
    privateDer.fill(0);
  }
  const enrolledAt = new Date(now()).toISOString();
  const record = {
    version: 1,
    tenantId,
    deviceId,
    keyId,
    protection: protector.scheme,
    publicKeyJwk,
    enrolledAt,
    protectedPrivateKeyBase64: protectedBytes.toString('base64'),
  };
  await writeProtectedJson(storePath, record, protector.restrictPath);
  return Object.freeze({
    tenantId,
    deviceId,
    keyId,
    publicKeyJwk,
    protection: protector.scheme,
    enrolledAt,
  });
}

export async function rotateDeviceIdentity({
  storePath,
  protector = defaultOsSecretProtector(),
  now = Date.now,
} = {}) {
  const current = JSON.parse(await readFile(storePath, 'utf8'));
  const enrolled = await enrollDeviceIdentity({
    tenantId: current.tenantId,
    deviceId: current.deviceId,
    storePath,
    protector,
    now,
  });
  return Object.freeze({
    ...enrolled,
    previousKeyId: current.keyId,
  });
}

export async function loadDeviceIdentity({
  storePath,
  protector = defaultOsSecretProtector(),
  now = Date.now,
} = {}) {
  const record = JSON.parse(await readFile(storePath, 'utf8'));
  if (record?.version !== 1 || !record?.protectedPrivateKeyBase64 || !record?.publicKeyJwk?.x) {
    throw new Error('invalid device identity record');
  }
  const protectedBytes = Buffer.from(record.protectedPrivateKeyBase64, 'base64');
  const privateDer = protector.unprotect(protectedBytes);
  let privateKey;
  try {
    privateKey = createPrivateKey({ key: privateDer, format: 'der', type: 'pkcs8' });
    const derivedJwk = createPublicKey(privateKey).export({ format: 'jwk' });
    if (derivedJwk.x !== record.publicKeyJwk.x) {
      throw new Error('device private key does not match stored public key');
    }
  } finally {
    privateDer.fill(0);
  }
  return Object.freeze({
    tenantId: record.tenantId,
    deviceId: record.deviceId,
    keyId: record.keyId,
    publicKeyJwk: record.publicKeyJwk,
    protection: record.protection,
    enrolledAt: record.enrolledAt,
    signAssertion({ method, path, bodyHash = null, ttlSeconds = 60 } = {}) {
      return signDeviceAssertion(privateKey, {
        tenantId: record.tenantId,
        deviceId: record.deviceId,
        keyId: record.keyId,
        method,
        path,
        bodyHash,
        iat: Math.floor(now() / 1000),
        ttlSeconds,
      });
    },
  });
}

/**
 * Relay-side enrolled device store: tracks per-device public keys, supports
 * rotation and instant revocation, and verifies mutual auth assertions.
 */
export function createDeviceRegistry({ storePath = null, now = Date.now } = {}) {
  const devices = new Map(); // `${tenantId}:${deviceId}` -> entry
  let loaded = !storePath;

  async function load() {
    if (loaded) return;
    try {
      const raw = JSON.parse(await readFile(storePath, 'utf8'));
      for (const row of Array.isArray(raw?.devices) ? raw.devices : []) {
        devices.set(`${row.tenantId}:${row.deviceId}`, row);
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    loaded = true;
  }

  async function save() {
    if (!storePath) return;
    await mkdir(dirname(storePath), { recursive: true, mode: 0o700 });
    const tmp = `${storePath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ devices: [...devices.values()] }, null, 2), { mode: 0o600 });
    await rename(tmp, storePath);
  }

  return {
    async enroll({ tenantId, deviceId, publicKeyJwk }) {
      await load();
      if (!tenantId || !deviceId || !publicKeyJwk?.x) throw new TypeError('invalid enrollment');
      const keyId = keyIdFromPublicKeyX(publicKeyJwk.x);
      const entry = {
        tenantId,
        deviceId,
        keyId,
        publicKeyX: publicKeyJwk.x,
        status: 'active',
        enrolledAt: new Date(now()).toISOString(),
        revokedAt: null,
      };
      devices.set(`${tenantId}:${deviceId}`, entry);
      await save();
      return { ...entry };
    },

    async rotate({ tenantId, deviceId, publicKeyJwk }) {
      await load();
      const k = `${tenantId}:${deviceId}`;
      const existing = devices.get(k);
      if (!existing) throw new Error('device not enrolled');
      if (existing.status === 'revoked') throw new Error('cannot rotate a revoked device');
      const keyId = keyIdFromPublicKeyX(publicKeyJwk.x);
      const updated = {
        ...existing,
        previousKeyId: existing.keyId,
        keyId,
        publicKeyX: publicKeyJwk.x,
        rotatedAt: new Date(now()).toISOString(),
      };
      devices.set(k, updated);
      await save();
      return { ...updated };
    },

    async revoke({ tenantId, deviceId, reason = 'admin-revoked' }) {
      await load();
      const k = `${tenantId}:${deviceId}`;
      const existing = devices.get(k);
      if (!existing) return { ok: false, error: 'device not found' };
      existing.status = 'revoked';
      existing.revokedAt = new Date(now()).toISOString();
      existing.revokedReason = String(reason).slice(0, 200);
      await save();
      return { ok: true, device: { ...existing } };
    },

    async get({ tenantId, deviceId }) {
      await load();
      const d = devices.get(`${tenantId}:${deviceId}`);
      return d ? { ...d } : null;
    },

    async verifyAssertion({ tenantId, deviceId, assertion, method, path, bodyHash = null }) {
      await load();
      const entry = devices.get(`${tenantId}:${deviceId}`);
      if (!entry) return { ok: false, status: 401, error: 'device not enrolled' };
      if (entry.status !== 'active') return { ok: false, status: 403, error: 'device revoked' };
      const v = verifyDeviceAssertion({
        publicKeyX: entry.publicKeyX,
        assertion,
        expectedTenantId: tenantId,
        expectedDeviceId: deviceId,
        expectedMethod: method,
        expectedPath: path,
        expectedBodyHash: bodyHash,
        now: now(),
      });
      if (!v.ok) return { ok: false, status: 401, error: v.error };
      return { ok: true, claims: v.claims, device: { ...entry } };
    },
  };
}
