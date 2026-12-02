#!/usr/bin/env node
// Chrome Native Messaging Host bridge for Commercial Helmian Guard <-> Spoke.
//
// Communicates with Chrome over stdin/stdout (4-byte LE length prefix + JSON)
// and connects locally to Spoke over the ACL-hardened session Named Pipe / UDS.
// ZERO TCP listeners, ZERO open ports, ZERO localhost HTTP.

import { pathToFileURL } from 'node:url';
import { connectLocalIpc, defaultIpcSessionFile, readIpcSessionFile } from '../src/autonudge/local-ipc.mjs';

export function encodeNativeMessage(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function createNativeMessageDecoder(onMessage) {
  let buf = Buffer.alloc(0);
  return function push(chunk) {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (len > 1024 * 1024) throw new Error('native message exceeds 1 MB');
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len).toString('utf8');
      buf = buf.subarray(4 + len);
      onMessage(JSON.parse(body));
    }
  };
}

export async function resolveNativeHostIpcConfig({
  ipcPath = process.env.HELMIAN_SPOKE_IPC_PATH,
  sessionSecret = process.env.HELMIAN_SPOKE_IPC_SECRET,
  sessionFile = process.env.HELMIAN_SPOKE_IPC_SESSION_FILE || defaultIpcSessionFile(),
  protector = undefined,
} = {}) {
  if (ipcPath && sessionSecret) {
    return { ipcPath, sessionSecret, source: 'env' };
  }
  const discovered = await readIpcSessionFile({
    sessionFile,
    ...(protector ? { protector } : {}),
  });
  return {
    ipcPath: ipcPath || discovered.ipcPath,
    sessionSecret: sessionSecret || discovered.sessionSecret,
    source: 'session-file',
  };
}

export async function runNativeHost({
  ipcPath = process.env.HELMIAN_SPOKE_IPC_PATH,
  sessionSecret = process.env.HELMIAN_SPOKE_IPC_SECRET,
  sessionFile = process.env.HELMIAN_SPOKE_IPC_SESSION_FILE || defaultIpcSessionFile(),
  protector = undefined,
  input = process.stdin,
  output = process.stdout,
  onClose = () => {},
} = {}) {
  const resolved = await resolveNativeHostIpcConfig({ ipcPath, sessionSecret, sessionFile, protector });
  const conn = await connectLocalIpc({
    ipcPath: resolved.ipcPath,
    sessionSecret: resolved.sessionSecret,
    clientId: 'helmian-guard-native-host',
  });
  conn.onPush((msg) => {
    output.write(encodeNativeMessage(msg));
  });
  conn.onClose(() => {
    onClose();
  });
  const decode = createNativeMessageDecoder(async (msg) => {
    try {
      const outbound = msg && typeof msg === 'object' && msg.id != null
        ? { ...msg, wakeRequestId: msg.wakeRequestId ?? msg.id }
        : msg;
      const reply = await conn.request(outbound);
      output.write(encodeNativeMessage(reply));
    } catch (err) {
      output.write(encodeNativeMessage({ ok: false, error: err.message }));
    }
  });
  input.on('data', decode);
  input.on('end', () => conn.close());
  return conn;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runNativeHost({
    onClose: () => process.exit(0),
  }).catch((err) => {
    process.stderr.write(`native host error: ${err.message}\n`);
    process.exit(1);
  });
}
