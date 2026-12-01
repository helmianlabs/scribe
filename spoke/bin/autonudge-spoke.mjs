#!/usr/bin/env node
// Commercial AutoNudge Spoke Daemon Entrypoint.
//
// Architectural invariants:
// - ZERO TCP listeners on localhost or LAN.
// - ONE outbound authenticated TLS channel to Helmian/Scribe relay (WSS + HTTPS long-poll fallback).
// - Local IPC ONLY via session-scoped Named Pipe (Windows) / 0o600 UDS (POSIX) with explicit ACL.
// - Windows Service / Startup ONLY keeps this process alive; it is NOT a scheduled polling mechanism.
// - Legacy `C:\Users\troyh\.scribe\mail-watcher.mjs` is DEV compatibility only and NEVER used here.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWakeAuditChain } from '../src/autonudge/audit-chain.mjs';
import { enrollDeviceIdentity, loadDeviceIdentity, rotateDeviceIdentity } from '../src/autonudge/device-identity.mjs';
import { createDurableWakeStore } from '../src/autonudge/durable-store.mjs';
import { createAutoNudgeEngine } from '../src/autonudge/engine.mjs';
import { defaultEnterprisePolicy } from '../src/autonudge/guard-policy.mjs';
import { buildLocalIpcPath, createLocalIpcServer, getCurrentWindowsIdentity } from '../src/autonudge/local-ipc.mjs';
import { createOutboundWakeClient } from '../src/autonudge/outbound-client.mjs';
import {
  createApiProviderWakeAdapter,
  createBrowserWakeAdapter,
  createDesktopWakeAdapter,
  createOpenWebUiLocalAdapter,
} from '../src/autonudge/wake-adapters.mjs';

function defaultStateDir() {
  const base = process.env.LOCALAPPDATA || join(homedir(), '.helmian');
  return join(base, 'Helmian', 'autonudge-spoke');
}

function flag(name) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx > 0 ? process.argv[idx + 1] : undefined;
}

export function createDaemonAdapters({
  cfg = {},
  dispatchBrowserWake = async () => ({ ok: false, retryable: true, reason: 'browser-ipc-not-connected' }),
  verifyReadState = null,
  scribeClient = null,
  fetchImpl = fetch,
  spawnImpl,
} = {}) {
  const adapters = [
    createBrowserWakeAdapter({
      sendWakeToExtension: dispatchBrowserWake,
    }),
  ];
  if (cfg.desktopTemplates && typeof cfg.desktopTemplates === 'object' && Object.keys(cfg.desktopTemplates).length > 0) {
    adapters.push(createDesktopWakeAdapter({
      templates: cfg.desktopTemplates,
      verifyReadState,
      ...(spawnImpl ? { spawnImpl } : {}),
    }));
  }
  if (cfg.openwebui && cfg.openwebui.baseUrl) {
    adapters.push(createOpenWebUiLocalAdapter({
      baseUrl: cfg.openwebui.baseUrl,
      model: cfg.openwebui.model || 'qwen3.5:4b',
      tokenProvider: cfg.openwebui.tokenProvider || (async () => cfg.openwebui.token || ''),
      scribeClient,
      fetchImpl,
      seats: cfg.openwebui.seats || ['qwen'],
    }));
  }
  if (cfg.providers && typeof cfg.providers === 'object') {
    for (const [provider, pCfg] of Object.entries(cfg.providers)) {
      adapters.push(createApiProviderWakeAdapter({
        provider,
        connections: pCfg.connections || {},
        scribeClient,
        fetchImpl,
        seats: pCfg.seats || [provider],
      }));
    }
  }
  return adapters;
}

export function createDaemonRuntime({
  cfg,
  deviceIdentity,
  store,
  audit,
  dispatchBrowserWake,
  verifyReadState = null,
  scribeClient = null,
  fetchImpl = fetch,
  allowInsecureLocalTest = false,
  spawnImpl,
}) {
  let client = null;
  const adapters = createDaemonAdapters({
    cfg,
    dispatchBrowserWake,
    verifyReadState,
    scribeClient,
    fetchImpl,
    spawnImpl,
  });
  const engine = createAutoNudgeEngine({
    tenantId: deviceIdentity.tenantId,
    deviceId: deviceIdentity.deviceId,
    relayPublicKeyX: cfg.relayPublicKeyX,
    relayKeyId: cfg.relayKeyId || null,
    policy: { ...defaultEnterprisePolicy(), ...(cfg.policy || {}) },
    store,
    audit,
    adapters,
    onAck: async (ack) => (client ? client.sendAck(ack) : false),
  });
  client = createOutboundWakeClient({
    relayUrl: cfg.relayUrl,
    wsUrl: cfg.wsUrl || null,
    deviceIdentity,
    fetchImpl,
    allowInsecureLocalTest,
    getCursors: () => store.getAllCursors(),
    getPendingAcks: () => store.listPendingAcks(),
    onAckConfirmed: (envelopeId) => store.removeAck(envelopeId),
    onWakeEnvelope: (env) => engine.handleWakeEnvelope(env),
  });
  return { engine, client, adapters };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const cmd = process.argv[2] || 'run';
  const stateDir = flag('state-dir') || defaultStateDir();
  const identityPath = join(stateDir, 'device-identity.json');
  const configPath = flag('config') || join(stateDir, 'autonudge-config.json');

  if (cmd === 'enroll') {
    const tenantId = flag('tenant');
    const deviceId = flag('device');
    if (!tenantId || !deviceId) {
      console.error('Usage: node spoke/bin/autonudge-spoke.mjs enroll --tenant <tenantId> --device <deviceId>');
      process.exit(2);
    }
    const pub = await enrollDeviceIdentity({ tenantId, deviceId, storePath: identityPath });
    console.log(JSON.stringify(pub, null, 2));
    process.exit(0);
  }

  if (cmd === 'rotate') {
    const pub = await rotateDeviceIdentity({ storePath: identityPath });
    console.log(JSON.stringify(pub, null, 2));
    process.exit(0);
  }

  if (cmd === 'run') {
    const cfg = JSON.parse(await readFile(configPath, 'utf8'));
    const deviceIdentity = await loadDeviceIdentity({ storePath: identityPath });
    const winId = getCurrentWindowsIdentity();
    const ipcPath = buildLocalIpcPath({ sessionId: winId.sessionId, ownerId: winId.sid || winId.username });

    const store = createDurableWakeStore({ path: join(stateDir, 'wake-state.json') });
    const audit = createWakeAuditChain({ file: join(stateDir, 'wake-audit.jsonl') });

    let runtime = null;
    const ipcServer = createLocalIpcServer({
      ipcPath,
      expectedOwnerSid: winId.sid,
      expectedSessionId: winId.sessionId,
      onReject: (info) => audit.append({
        stage: 'ipc_rejected',
        tenantId: deviceIdentity.tenantId,
        deviceId: deviceIdentity.deviceId,
        outcome: 'rejected',
        reason: info.reason,
        detail: info,
      }),
      onMessage: async (msg) => {
        if (msg.type === 'health') return { ok: true, health: await runtime.engine.healthStatus() };
        return { ok: false, error: 'unsupported IPC request' };
      },
    });
    await ipcServer.start();

    runtime = createDaemonRuntime({ cfg, deviceIdentity, store, audit });
    await runtime.engine.replayPending();
    runtime.client.start();

    const shutdown = async () => {
      runtime.client.stop();
      await ipcServer.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }
}
