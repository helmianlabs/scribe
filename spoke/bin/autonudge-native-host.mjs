#!/usr/bin/env node
// Chrome Native Messaging Host bridge for Commercial Helmian Guard <-> Spoke.
//
// Communicates with Chrome over stdin/stdout (4-byte LE length prefix + JSON)
// and connects locally to Spoke over the ACL-hardened session Named Pipe / UDS.
// ZERO TCP listeners, ZERO open ports, ZERO localhost HTTP.

import { connectLocalIpc } from '../src/autonudge/local-ipc.mjs';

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

export async function runNativeHost({
  ipcPath = process.env.HELMIAN_SPOKE_IPC_PATH,
  sessionSecret = process.env.HELMIAN_SPOKE_IPC_SECRET,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const conn = await connectLocalIpc({ ipcPath, sessionSecret, clientId: 'helmian-guard-native-host' });
  conn.onPush((msg) => {
    output.write(encodeNativeMessage(msg));
  });
  const decode = createNativeMessageDecoder(async (msg) => {
    try {
      const reply = await conn.request(msg);
      output.write(encodeNativeMessage(reply));
    } catch (err) {
      output.write(encodeNativeMessage({ ok: false, error: err.message }));
    }
  });
  input.on('data', decode);
  input.on('end', () => conn.close());
  return conn;
}

if (process.argv[1] && process.argv[1].endsWith('autonudge-native-host.mjs')) {
  runNativeHost().catch((err) => {
    process.stderr.write(`native host error: ${err.message}\n`);
    process.exit(1);
  });
}
