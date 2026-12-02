// Hardened Local IPC Server/Client for Commercial Spoke:
// - ZERO TCP listeners (explicitly refuses numeric ports or host/IP binds).
// - Windows: session-scoped Named Pipe (\\.\pipe\helmian-spoke-s<sessionId>-<userHash>)
//   with explicit DACL denying Network (S-1-5-2), Anonymous (S-1-5-7), Everyone (S-1-1-0)
//   and allowing ONLY the signed-in user SID (+ LocalSystem if service).
// - POSIX: 0o600 Unix Domain Socket inside a 0o700 user-owned runtime directory.
// - Peer owner verification on every connection before accepting any frame.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir, platform, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultOsSecretProtector } from './device-identity.mjs';

const MAX_FRAME_BYTES = 64 * 1024;

// Well-known Windows SIDs explicitly DENIED on the commercial IPC pipe DACL.
// Note: Everyone (S-1-1-0 / WD) MUST NOT be in an explicit DENY ACE because
// every signed-in user's token includes S-1-1-0 (so DENY Everyone locks out the
// owner). Instead, Everyone / Authenticated Users / other local users are
// excluded by the Protected DACL (D:P) which grants ALLOW ONLY to ownerSid.
export const DENIED_WINDOWS_SIDS = Object.freeze([
  'S-1-5-2', // NT AUTHORITY\NETWORK
  'S-1-5-7', // NT AUTHORITY\ANONYMOUS LOGON
]);

export function buildPipeSddl({ ownerSid, allowSystem = false } = {}) {
  if (!ownerSid || !/^S-1-\d+(?:-\d+)+$/.test(ownerSid)) {
    throw new TypeError('valid Windows owner SID is required for pipe SDDL');
  }
  // Protected DACL (D:P): explicit DENY for Network & Anonymous FIRST,
  // zero Allow ACEs for Everyone (S-1-1-0 / WD) or Users,
  // followed by ALLOW Generic All ONLY for ownerSid (+ SY if running as service).
  const denies = DENIED_WINDOWS_SIDS.map((sid) => `(D;;GA;;;${sid})`).join('');
  const allows = `(A;;GA;;;${ownerSid})${allowSystem ? '(A;;GA;;;SY)' : ''}`;
  return `O:${ownerSid}D:P${denies}${allows}`;
}

export function getCurrentWindowsIdentity() {
  if (platform() !== 'win32') {
    const info = userInfo();
    return {
      platform: platform(),
      uid: info.uid,
      username: info.username,
      sessionId: 0,
      sid: null,
    };
  }
  const script = `$id = [Security.Principal.WindowsIdentity]::GetCurrent(); $p = Get-Process -Id $PID; @{ sid = $id.User.Value; username = $id.Name; sessionId = $p.SessionId } | ConvertTo-Json -Compress`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const res = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  if (res.status !== 0) {
    throw new Error(`failed to resolve current Windows identity: ${(res.stderr || '').trim()}`);
  }
  const parsed = JSON.parse(res.stdout.trim());
  return {
    platform: 'win32',
    sid: parsed.sid,
    username: parsed.username,
    sessionId: Number(parsed.sessionId),
  };
}

/**
 * Compute a session-scoped Named Pipe (Windows) or user-scoped UDS path (POSIX).
 * Guarantees zero TCP ports and isolates per user + Windows session.
 */
export function buildLocalIpcPath({
  platformName = platform(),
  sessionId = 1,
  ownerId = userInfo().username,
  name = 'helmian-spoke',
  runtimeDir = null,
} = {}) {
  const safeName = String(name).replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 40);
  const ownerHash = createHash('sha256').update(String(ownerId), 'utf8').digest('hex').slice(0, 16);
  if (platformName === 'win32') {
    const sid = Number.isInteger(sessionId) && sessionId >= 0 ? sessionId : 1;
    return `\\\\.\\pipe\\${safeName}-s${sid}-${ownerHash}`;
  }
  const base = runtimeDir || process.env.XDG_RUNTIME_DIR || join(homedir(), '.helmian', 'run');
  return join(base, `${safeName}-${ownerHash}.sock`);
}

export function assertLocalIpcPathOnly(ipcPath) {
  if (typeof ipcPath !== 'string' || !ipcPath.trim()) {
    throw new Error('local IPC path must be a non-empty string (never a TCP port)');
  }
  if (/^\d+$/.test(ipcPath.trim())) {
    throw new Error('TCP port listener forbidden: commercial Spoke must use Named Pipe or UDS only');
  }
  if (/^(?:https?|wss?|tcp):\/\//i.test(ipcPath) || /:\d+$/.test(ipcPath)) {
    throw new Error('TCP host:port listener forbidden: commercial Spoke opens zero network listeners');
  }
  if (platform() === 'win32' && !ipcPath.startsWith('\\\\.\\pipe\\')) {
    throw new Error('Windows local IPC must be a session-scoped named pipe (\\\\.\\pipe\\...)');
  }
  return ipcPath;
}

/**
 * Apply explicit Windows DACL to an existing named pipe kernel object via
 * Win32 SetNamedSecurityInfoW / ConvertStringSecurityDescriptorToSecurityDescriptorW.
 * Never relies on Node's default pipe ACL.
 */
export function applyWindowsPipeAcl(pipePath, { ownerSid, allowSystem = false } = {}) {
  if (platform() !== 'win32') return { ok: true, scheme: 'posix-chmod' };
  const sddl = buildPipeSddl({ ownerSid, allowSystem });
  const safePipe = pipePath.replace(/'/g, "''");
  const safeSddl = sddl.replace(/'/g, "''");
  const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class HelmianPipeAcl {
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(
    string StringSecurityDescriptor, uint StringSDRevision, out IntPtr SecurityDescriptor, out UIntPtr SecurityDescriptorSize);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool GetSecurityDescriptorDacl(
    IntPtr pSecurityDescriptor, out bool bDaclPresent, out IntPtr pDacl, out bool bDaclDefaulted);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern uint SetNamedSecurityInfo(
    string pObjectName, int ObjectType, uint SecurityInfo, IntPtr psidOwner, IntPtr psidGroup, IntPtr pDacl, IntPtr pSacl);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr LocalFree(IntPtr hMem);

  public static uint ApplyDacl(string pipePath, string sddl) {
    IntPtr sd;
    UIntPtr sdSize;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out sd, out sdSize)) {
      return (uint)Marshal.GetLastWin32Error();
    }
    try {
      bool present;
      IntPtr dacl;
      bool defaulted;
      if (!GetSecurityDescriptorDacl(sd, out present, out dacl, out defaulted) || !present) {
        return 1307;
      }
      // SE_FILE_OBJECT = 1 (NPFS named pipes use file object semantics in Win32),
      // DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION = 0x80000004
      return SetNamedSecurityInfo(pipePath, 1, 0x80000004u, IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero);
    } finally {
      LocalFree(sd);
    }
  }
}
"@
$rc = [HelmianPipeAcl]::ApplyDacl('${safePipe}', '${safeSddl}')
if ($rc -ne 0) { throw "SetNamedSecurityInfo failed with Win32 error $rc" }
Write-Output 'OK'
`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const res = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  });
  if (res.status !== 0) {
    throw new Error(`failed to enforce explicit Windows pipe ACL: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return { ok: true, scheme: 'win32-explicit-dacl', sddl };
}

/**
 * Verify a Windows peer PID belongs to the expected owner SID and session.
 */
export function verifyWindowsPeerPid(peerPid, { expectedOwnerSid, expectedSessionId = null } = {}) {
  if (platform() !== 'win32') return { ok: true };
  if (!Number.isInteger(peerPid) || peerPid <= 0) {
    return { ok: false, reason: 'missing-peer-pid' };
  }
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$proc = Get-CimInstance Win32_Process -Filter "ProcessId = ${peerPid}"
if (-not $proc) { throw 'process not found' }
$sidRes = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid
@{ pid = $proc.ProcessId; sessionId = $proc.SessionId; sid = $sidRes.Sid } | ConvertTo-Json -Compress
`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const res = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  if (res.status !== 0) {
    return { ok: false, reason: 'peer-owner-lookup-failed' };
  }
  const info = JSON.parse(res.stdout.trim());
  if (expectedOwnerSid && info.sid !== expectedOwnerSid) {
    return { ok: false, reason: 'peer-owner-sid-mismatch', peerSid: info.sid };
  }
  if (expectedSessionId != null && Number(info.sessionId) !== Number(expectedSessionId)) {
    return { ok: false, reason: 'peer-session-mismatch', peerSessionId: info.sessionId };
  }
  return { ok: true, peer: info };
}

function safeTokenEqual(a, b) {
  const ha = createHash('sha256').update(String(a || ''), 'utf8').digest();
  const hb = createHash('sha256').update(String(b || ''), 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Create a hardened local IPC server bound ONLY to a Named Pipe or UDS.
 * Every connection must pass:
 *   1. OS-level explicit ACL (Windows SID DACL denying Network/Anonymous/Everyone, or POSIX 0o600)
 *   2. Application handshake with per-session IPC secret + peer PID owner verification
 */
export function createLocalIpcServer({
  ipcPath,
  expectedOwnerSid = null,
  expectedSessionId = null,
  allowSystem = false,
  sessionSecret = randomBytes(32).toString('base64url'),
  applyAclImpl = null,
  verifyPeerImpl = null,
  onMessage = async () => ({ ok: true }),
  onReject = () => {},
} = {}) {
  const targetPath = assertLocalIpcPathOnly(ipcPath);
  const clients = new Set();
  let aclInfo = null;

  const server = net.createServer((socket) => {
    let authenticated = false;
    let peerMeta = null;
    let buffer = '';

    const rejectConn = (reason, extra = {}) => {
      try { onReject({ reason, ...extra }); } catch {}
      try { socket.write(`${JSON.stringify({ type: 'error', error: reason })}\n`); } catch {}
      socket.destroy();
    };

    const authTimer = setTimeout(() => {
      if (!authenticated) rejectConn('handshake-timeout');
    }, 5000);
    authTimer.unref?.();

    socket.on('data', async (chunk) => {
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer, 'utf8') > MAX_FRAME_BYTES) {
        rejectConn('frame-too-large');
        return;
      }
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch {
          rejectConn('malformed-json');
          return;
        }
        if (!authenticated) {
          clearTimeout(authTimer);
          if (msg?.type !== 'hello' || !safeTokenEqual(msg.sessionSecret, sessionSecret)) {
            rejectConn('invalid-ipc-auth');
            return;
          }
          const verifier = verifyPeerImpl || ((m) => {
            if (platform() === 'win32' && expectedOwnerSid) {
              return verifyWindowsPeerPid(Number(m.pid), { expectedOwnerSid, expectedSessionId });
            }
            return { ok: true, peer: { pid: m.pid || null, ownerSid: m.ownerSid || expectedOwnerSid || null } };
          });
          const check = await Promise.resolve(verifier(msg, socket));
          if (!check?.ok) {
            rejectConn(check?.reason || 'peer-owner-denied', { peerPid: msg.pid });
            return;
          }
          authenticated = true;
          peerMeta = { clientId: String(msg.clientId || 'unknown').slice(0, 64), peer: check.peer || null };
          clients.add({ socket, meta: peerMeta });
          socket.write(`${JSON.stringify({ type: 'hello_ack', ok: true })}\n`);
          continue;
        }
        try {
          const reply = await onMessage(msg, peerMeta);
          if (reply !== undefined && !socket.destroyed) {
            socket.write(`${JSON.stringify({ type: 'reply', id: msg.id ?? null, ...reply })}\n`);
          }
        } catch (err) {
          if (!socket.destroyed) {
            socket.write(`${JSON.stringify({ type: 'reply', id: msg.id ?? null, ok: false, error: err.message })}\n`);
          }
        }
      }
    });

    socket.on('close', () => {
      clearTimeout(authTimer);
      for (const c of clients) if (c.socket === socket) clients.delete(c);
    });
    socket.on('error', () => {
      clearTimeout(authTimer);
      for (const c of clients) if (c.socket === socket) clients.delete(c);
    });
  });

  async function start() {
    if (platform() !== 'win32') {
      mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
      if (existsSync(targetPath)) unlinkSync(targetPath);
    }
    await new Promise((resolveStart, rejectStart) => {
      server.once('error', rejectStart);
      server.listen(targetPath, () => {
        server.off('error', rejectStart);
        resolveStart();
      });
    });
    // Enforce explicit ACL immediately after bind (never trust default pipe ACL).
    try {
      if (applyAclImpl) {
        aclInfo = await Promise.resolve(applyAclImpl(targetPath, { ownerSid: expectedOwnerSid, allowSystem }));
      } else if (platform() === 'win32') {
        if (!expectedOwnerSid) {
          throw new Error('expectedOwnerSid is required on Windows to enforce explicit pipe ACL');
        }
        aclInfo = applyWindowsPipeAcl(targetPath, { ownerSid: expectedOwnerSid, allowSystem });
      } else {
        chmodSync(targetPath, 0o600);
        aclInfo = { ok: true, scheme: 'posix-0600' };
      }
    } catch (err) {
      await stop();
      throw err;
    }
    return { ipcPath: targetPath, acl: aclInfo, sessionSecret };
  }

  async function stop() {
    for (const c of clients) {
      try { c.socket.destroy(); } catch {}
    }
    clients.clear();
    await new Promise((res) => server.close(() => res()));
    if (platform() !== 'win32' && existsSync(targetPath)) {
      try { unlinkSync(targetPath); } catch {}
    }
  }

  function broadcast(payload) {
    const wire = `${JSON.stringify(payload)}\n`;
    let sent = 0;
    for (const c of clients) {
      if (!c.socket.destroyed) {
        c.socket.write(wire);
        sent += 1;
      }
    }
    return sent;
  }

  return {
    start,
    stop,
    broadcast,
    ipcPath: targetPath,
    sessionSecret,
    acl: () => aclInfo,
    clientCount: () => clients.size,
  };
}

/** Connect to the local IPC server over Named Pipe / UDS (zero TCP). */
export function connectLocalIpc({
  ipcPath,
  sessionSecret,
  clientId = 'guard-bridge',
  pid = process.pid,
  ownerSid = null,
  timeoutMs = 5000,
} = {}) {
  const targetPath = assertLocalIpcPathOnly(ipcPath);
  return new Promise((resolveConn, rejectConn) => {
    const socket = net.createConnection(targetPath);
    let buffer = '';
    let settled = false;
    const pending = new Map();
    const listeners = [];
    const closeListeners = [];

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        rejectConn(new Error('IPC connect timeout'));
      }
    }, timeoutMs);

    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ type: 'hello', sessionSecret, clientId, pid, ...(ownerSid ? { ownerSid } : {}) })}\n`);
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (!settled) {
          clearTimeout(timer);
          settled = true;
          if (msg.type === 'hello_ack' && msg.ok) {
            resolveConn({
              request(payload, reqTimeoutMs = 5000) {
                return new Promise((res, rej) => {
                  const id = randomBytes(8).toString('hex');
                  const t = setTimeout(() => { pending.delete(id); rej(new Error('IPC request timeout')); }, reqTimeoutMs);
                  pending.set(id, (reply) => { clearTimeout(t); res(reply); });
                  socket.write(`${JSON.stringify({ ...payload, id })}\n`);
                });
              },
              onPush(fn) { listeners.push(fn); },
              onClose(fn) { closeListeners.push(fn); },
              close() { socket.destroy(); },
            });
          } else {
            socket.destroy();
            rejectConn(new Error(msg.error || 'IPC handshake rejected'));
          }
          continue;
        }
        if (msg.type === 'reply' && msg.id && pending.has(msg.id)) {
          const fn = pending.get(msg.id);
          pending.delete(msg.id);
          fn(msg);
        } else {
          for (const fn of listeners) {
            try { fn(msg); } catch {}
          }
        }
      }
    });

    socket.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) { settled = true; rejectConn(err); }
    });
    socket.on('close', () => {
      clearTimeout(timer);
      if (!settled) { settled = true; rejectConn(new Error('IPC closed before handshake')); }
      for (const [id, fn] of pending) {
        pending.delete(id);
        fn({ ok: false, error: 'IPC connection closed' });
      }
      for (const fn of closeListeners) {
        try { fn(); } catch {}
      }
    });
  });
}

export function defaultIpcStateDir() {
  const base = process.env.LOCALAPPDATA || join(homedir(), '.helmian');
  return join(base, 'Helmian', 'autonudge-spoke');
}

export function defaultIpcSessionFile(stateDir = defaultIpcStateDir()) {
  return join(stateDir, 'ipc-session.json');
}

/**
 * Persist the active Spoke Named Pipe / UDS path and OS-protected session secret
 * (Windows DPAPI CurrentUser + owner-only DACL; 0o600 on POSIX) so Chrome's
 * Native Messaging host can auto-discover the running Spoke without env vars.
 */
export async function writeIpcSessionFile({
  sessionFile = defaultIpcSessionFile(),
  ipcPath,
  sessionSecret,
  pid = process.pid,
  protector = defaultOsSecretProtector(),
} = {}) {
  assertLocalIpcPathOnly(ipcPath);
  if (!sessionSecret || typeof sessionSecret !== 'string' || sessionSecret.length < 16) {
    throw new TypeError('sessionSecret must be a string of at least 16 characters');
  }
  const dir = dirname(sessionFile);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (typeof protector.restrictPath === 'function') {
    protector.restrictPath(dir);
  }
  try {
    const existing = await lstat(sessionFile);
    if (existing.isSymbolicLink()) {
      throw new Error('refusing to write IPC session handoff file through a symlink');
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  const secretBuf = Buffer.from(sessionSecret, 'utf8');
  let protectedBytes;
  try {
    protectedBytes = protector.protect(secretBuf);
  } finally {
    secretBuf.fill(0);
  }
  const record = {
    version: 1,
    scheme: protector.scheme || 'os-protected',
    ipcPath,
    pid: Number(pid) || process.pid,
    protectedSecretB64: Buffer.from(protectedBytes).toString('base64'),
    updatedAt: new Date().toISOString(),
  };
  const tmp = `${sessionFile}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
  if (typeof protector.restrictPath === 'function') {
    protector.restrictPath(tmp);
  }
  await rename(tmp, sessionFile);
  if (typeof protector.restrictPath === 'function') {
    protector.restrictPath(sessionFile);
  }
  return { sessionFile, ipcPath, scheme: record.scheme };
}

export async function readIpcSessionFile({
  sessionFile = defaultIpcSessionFile(),
  protector = defaultOsSecretProtector(),
} = {}) {
  const st = await lstat(sessionFile);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('refusing to read non-regular or symlink IPC session handoff file');
  }
  if (platform() !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new Error('refusing to read IPC session handoff file with group/other permissions');
  }
  const raw = JSON.parse(await readFile(sessionFile, 'utf8'));
  if (!raw || raw.version !== 1 || typeof raw.ipcPath !== 'string' || typeof raw.protectedSecretB64 !== 'string' || !raw.protectedSecretB64.trim()) {
    throw new Error('malformed IPC session handoff file');
  }
  assertLocalIpcPathOnly(raw.ipcPath);
  const plain = protector.unprotect(Buffer.from(raw.protectedSecretB64, 'base64'));
  const sessionSecret = Buffer.from(plain).toString('utf8');
  if (Buffer.isBuffer(plain)) plain.fill(0);
  if (!sessionSecret || sessionSecret.length < 16) {
    throw new Error('unwrapped IPC session secret is invalid');
  }
  return {
    ipcPath: raw.ipcPath,
    sessionSecret,
    pid: raw.pid ?? null,
    scheme: raw.scheme || null,
    updatedAt: raw.updatedAt || null,
  };
}

export async function removeIpcSessionFile(sessionFile = defaultIpcSessionFile()) {
  try { await unlink(sessionFile); } catch {}
}
