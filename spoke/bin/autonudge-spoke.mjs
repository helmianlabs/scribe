#!/usr/bin/env node
// Commercial AutoNudge Spoke Daemon Entrypoint.
//
// Architectural invariants:
// - ZERO TCP listeners on localhost or LAN.
// - ONE outbound authenticated TLS channel to Helmian/Scribe relay (WSS + HTTPS long-poll fallback).
// - Local IPC ONLY via session-scoped Named Pipe (Windows) / 0o600 UDS (POSIX) with explicit ACL.
// - Windows Service / Startup ONLY keeps this process alive; it is NOT a scheduled polling mechanism.
// - Legacy `C:\Users\troyh\.scribe\mail-watcher.mjs` is DEV compatibility only and NEVER used here.

import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWakeAuditChain } from '../src/autonudge/audit-chain.mjs';
import { enrollDeviceIdentity, loadDeviceIdentity, rotateDeviceIdentity } from '../src/autonudge/device-identity.mjs';
import { createDurableWakeStore } from '../src/autonudge/durable-store.mjs';
import { createAutoNudgeEngine } from '../src/autonudge/engine.mjs';
import { defaultEnterprisePolicy } from '../src/autonudge/guard-policy.mjs';
import {
  buildLocalIpcPath,
  createLocalIpcServer,
  defaultIpcSessionFile,
  getCurrentWindowsIdentity,
  removeIpcSessionFile,
  writeIpcSessionFile,
} from '../src/autonudge/local-ipc.mjs';
import { createOutboundWakeClient } from '../src/autonudge/outbound-client.mjs';
import {
  createApiProviderWakeAdapter,
  createBrowserWakeAdapter,
  createDesktopWakeAdapter,
  createOpenWebUiLocalAdapter,
  createScribeReceiptVerifier,
} from '../src/autonudge/wake-adapters.mjs';

function defaultStateDir() {
  const base = process.env.LOCALAPPDATA || join(homedir(), '.helmian');
  return join(base, 'Helmian', 'autonudge-spoke');
}

function flag(name) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx > 0 ? process.argv[idx + 1] : undefined;
}

/**
 * Zero-dependency Scribe MCP Streamable HTTP JSON-RPC client used by the
 * commercial daemon for correlated receipt verification (`message_receipts`)
 * and local/API mail read+reply (`read_message` / `send_message`).
 * Credentials are supplied dynamically (never hardcoded).
 */
export function parseMcpToolJson(raw) {
  let txt = String(raw || '').trim();
  if (!txt) return {};
  txt = txt.replace(/^===== SCRIBE MAILBOX =====[\s\S]*?===== \/SCRIBE MAILBOX =====\s*/i, '').trim();
  if (!txt) return {};
  if (txt.startsWith('{') || txt.startsWith('[')) {
    return JSON.parse(txt);
  }
  const brace = txt.indexOf('{');
  if (brace >= 0) return JSON.parse(txt.slice(brace));
  throw new SyntaxError('No JSON object in MCP tool text');
}

export function createFileTokenProvider({ tokenFile, tokenUrl = null, fetchImpl = fetch } = {}) {
  let cachedToken = null;
  function readDoc() {
    return JSON.parse(readFileSync(tokenFile, 'utf8'));
  }
  async function getToken() {
    if (cachedToken) return cachedToken;
    const doc = readDoc();
    cachedToken = doc.access_token || doc.token || null;
    return cachedToken;
  }
  async function refresh() {
    const doc = readDoc();
    if (!doc.refresh_token || !doc.client_id) return null;
    const endpoint = tokenUrl || 'https://scribe.dairyforge.com/token';
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: doc.client_id,
        refresh_token: doc.refresh_token,
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.access_token) return null;
    const merged = { ...doc, ...data };
    writeFileSync(tokenFile, JSON.stringify(merged, null, 2), 'utf8');
    cachedToken = data.access_token;
    return cachedToken;
  }
  return Object.assign(getToken, { refresh });
}

export function createScribeMcpClient({
  url,
  tokenProvider = null,
  fetchImpl = fetch,
  timeoutMs = 10_000,
} = {}) {
  if (!url) throw new TypeError('Scribe MCP url is required');
  let rpcId = 0;

  async function doFetch(token, name, args, signal) {
    return fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++rpcId,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
      signal,
    });
  }

  async function callTool(name, args) {
    let token = typeof tokenProvider === 'function' ? await tokenProvider() : null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      let res = await doFetch(token, name, args, ctrl.signal);
      if (res.status === 401 && typeof tokenProvider?.refresh === 'function') {
        const refreshed = await tokenProvider.refresh();
        if (refreshed) {
          token = refreshed;
          res = await doFetch(token, name, args, ctrl.signal);
        }
      }
      if (!res.ok) throw new Error(`Scribe MCP HTTP ${res.status}`);
      const text = await res.text();
      const json = text.trim().startsWith('{')
        ? JSON.parse(text)
        : JSON.parse((/^data: (.*)$/m.exec(text) || [])[1] || 'null');
      if (!json?.result || json.result.isError) {
        throw new Error(`Scribe MCP tool error (${name})`);
      }
      const joined = (json.result.content || []).map((c) => c.text || '').join('\n').trim();
      return joined ? parseMcpToolJson(joined) : {};
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async readMessage({ agentName, messageId }) {
      const data = await callTool('read_message', { agent_name: agentName, message_id: Number(messageId) });
      return data?.message || data;
    },
    async sendMessage({ from, to, replyTo, threadId, subject, body }) {
      return callTool('send_message', {
        from,
        to,
        subject,
        body,
        ...(replyTo != null ? { reply_to: Number(replyTo) } : {}),
        ...(threadId != null ? { thread_id: Number(threadId) } : {}),
      });
    },
    async getMessageReceipts({ tenantId = null, agentName, seatId, messageId, threadId = null, correlationId = null, envelopeId = null }) {
      const targetSeat = seatId || agentName;
      const data = await callTool('message_receipts', {
        agent_name: targetSeat,
        message_ids: [Number(messageId)],
      });
      const matchedMsg = Array.isArray(data?.messages)
        ? data.messages.find((m) => Number(m?.id ?? m?.message_id) === Number(messageId)) || null
        : null;
      const list = Array.isArray(data?.receipts)
        ? data.receipts
        : (Array.isArray(matchedMsg?.receipts) ? matchedMsg.receipts : []);
      const readReceipt = list.find((r) => r.agent === targetSeat && (r.kind === 'read' || r.kind === 'ack')) || null;
      return {
        read: Boolean(readReceipt),
        replied: Boolean(data?.replied === true || matchedMsg?.replied === true),
        ...(tenantId ? { tenantId } : {}),
        seatId: targetSeat,
        messageId: Number(messageId),
        ...(threadId != null ? { threadId: Number(threadId) } : {}),
        ...(correlationId ? { correlationId } : {}),
        ...(envelopeId ? { envelopeId } : {}),
        kind: readReceipt?.kind || (list.find((r) => r.agent === targetSeat)?.kind ?? null),
        receipts: list,
      };
    },
  };
}

/**
 * Correlated local Named Pipe / UDS bridge between Spoke daemon and the
 * Chrome Native Messaging Host (`autonudge-native-host.mjs` <-> Guard `spoke-wake.js`).
 * ZERO TCP listeners.
 */
export function createIpcBrowserWakeBridge({ ipcServer, timeoutMs = 15_000 } = {}) {
  const waiters = new Map(); // wakeRequestId -> { resolve, timer }

  function settle(id, msg) {
    const entry = waiters.get(id);
    if (!entry) return false;
    waiters.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(msg);
    return true;
  }

  function handleIpcReceipt(msg) {
    if (!msg || msg.type !== 'helmian:spoke-wake-receipt') return false;
    if (msg.wakeRequestId && settle(msg.wakeRequestId, msg)) return true;
    if (msg.id && settle(msg.id, msg)) return true;
    if (msg.envelopeId && settle(msg.envelopeId, msg)) return true;
    return false;
  }

  async function dispatchBrowserWake(payload) {
    if (!ipcServer || typeof ipcServer.broadcast !== 'function' || ipcServer.clientCount() < 1) {
      return { ok: false, retryable: true, reason: 'browser-ipc-not-connected', detail: 'no Guard Native Messaging bridge connected' };
    }
    const id = payload.envelopeId || `bw_${randomBytes(8).toString('hex')}`;
    return new Promise((resolveWake) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        resolveWake({ ok: false, retryable: true, reason: 'extension-unavailable', detail: 'Guard IPC wake receipt timed out' });
      }, timeoutMs);
      waiters.set(id, { resolve: resolveWake, timer });
      const sent = ipcServer.broadcast({ ...payload, id });
      if (sent < 1) {
        waiters.delete(id);
        clearTimeout(timer);
        resolveWake({ ok: false, retryable: true, reason: 'browser-ipc-not-connected', detail: 'no active IPC sockets' });
      }
    });
  }

  function close() {
    for (const [id, entry] of waiters) {
      waiters.delete(id);
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, retryable: true, reason: 'extension-unavailable', detail: 'daemon stopping' });
    }
  }

  return { dispatchBrowserWake, handleIpcReceipt, close };
}

function resolveApiSeatModels(provider, pCfg) {
  if (pCfg?.seatModels && typeof pCfg.seatModels === 'object' && Object.keys(pCfg.seatModels).length > 0) {
    return { ...pCfg.seatModels };
  }
  const seats = Array.isArray(pCfg?.seats) ? pCfg.seats : [];
  const defaultModel = pCfg?.model
    || pCfg?.connections?.[provider]?.models?.[0]
    || null;
  if (!seats.length || !defaultModel) return {};
  return Object.fromEntries(seats.map((s) => [s, defaultModel]));
}

export function createDaemonAdapters({
  cfg = {},
  dispatchBrowserWake = async () => ({ ok: false, retryable: true, reason: 'browser-ipc-not-connected' }),
  verifyReadState = null,
  scribeClient = null,
  fetchImpl = fetch,
  spawnImpl,
  budgetStore = null,
  modelProviderFn = null,
  extraAdapters = [],
} = {}) {
  const effectiveVerifier = typeof verifyReadState === 'function'
    ? verifyReadState
    : (scribeClient && typeof scribeClient.getMessageReceipts === 'function'
      ? createScribeReceiptVerifier(scribeClient, cfg.receiptVerifier || {})
      : null);

  const adapters = [
    createBrowserWakeAdapter({
      ...(cfg.browser?.sitesBySeat ? { sitesBySeat: cfg.browser.sitesBySeat } : {}),
      sendWakeToExtension: dispatchBrowserWake,
      verifyReadState: effectiveVerifier,
    }),
  ];

  const desktopTemplates = cfg.desktopTemplates || cfg.adapters?.desktop?.templates || null;
  if (desktopTemplates && typeof desktopTemplates === 'object' && Object.keys(desktopTemplates).length > 0) {
    adapters.push(createDesktopWakeAdapter({
      templates: desktopTemplates,
      verifyReadState: effectiveVerifier,
      ...(spawnImpl ? { spawnImpl } : {}),
    }));
  }

  const owuiCfg = cfg.openwebui || cfg.adapters?.openwebui || null;
  if (owuiCfg && owuiCfg.baseUrl) {
    adapters.push(createOpenWebUiLocalAdapter({
      baseUrl: owuiCfg.baseUrl,
      model: owuiCfg.model || 'qwen3.5:4b',
      tokenProvider: owuiCfg.tokenProvider || (async () => (owuiCfg.tokenEnv ? process.env[owuiCfg.tokenEnv] : owuiCfg.token) || ''),
      scribeClient,
      verifyReadState: effectiveVerifier,
      fetchImpl,
      seats: owuiCfg.seats || ['qwen'],
    }));
  }

  const providersCfg = cfg.providers || cfg.adapters?.providers || null;
  if (providersCfg && typeof providersCfg === 'object') {
    for (const [provider, pCfg] of Object.entries(providersCfg)) {
      const seatModels = resolveApiSeatModels(provider, pCfg);
      adapters.push(createApiProviderWakeAdapter({
        provider,
        connections: pCfg.connections || {},
        seatModels,
        scribeClient,
        verifyReadState: effectiveVerifier,
        fetchImpl,
        budgetStore: pCfg.budgetStore ?? budgetStore,
        ...(pCfg.maxTokens ? { maxTokens: pCfg.maxTokens } : {}),
        ...(modelProviderFn ? { modelProviderFn } : {}),
      }));
    }
  }

  for (const extra of extraAdapters || []) {
    adapters.push(extra);
  }
  return adapters;
}

export function createDaemonRuntime({
  cfg,
  deviceIdentity,
  store,
  audit,
  ipcServer = null,
  dispatchBrowserWake = null,
  verifyReadState = null,
  scribeClient = null,
  fetchImpl = fetch,
  webSocketFactory = null,
  allowInsecureLocalTest = false,
  spawnImpl,
  budgetStore = null,
  modelProviderFn = null,
  extraAdapters = [],
  now = Date.now,
  replayIntervalMs = 0,
}) {
  const effectiveScribeClient = scribeClient || (cfg?.scribe?.url
    ? createScribeMcpClient({
      url: cfg.scribe.url,
      tokenProvider: cfg.scribe.tokenProvider
        || (cfg.scribe.tokenFile
          ? createFileTokenProvider({
            tokenFile: cfg.scribe.tokenFile,
            tokenUrl: cfg.scribe.tokenUrl || `${new URL(cfg.scribe.url).origin}/token`,
            fetchImpl,
          })
          : (async () => (cfg.scribe.tokenEnv ? process.env[cfg.scribe.tokenEnv] : null))),
      fetchImpl,
      timeoutMs: cfg.scribe.timeoutMs || 10_000,
    })
    : null);

  const ipcBridge = ipcServer ? createIpcBrowserWakeBridge({ ipcServer, timeoutMs: cfg?.browser?.timeoutMs || 15_000 }) : null;
  const effectiveBrowserDispatch = typeof dispatchBrowserWake === 'function'
    ? dispatchBrowserWake
    : (ipcBridge ? ipcBridge.dispatchBrowserWake : async () => ({ ok: false, retryable: true, reason: 'browser-ipc-not-connected' }));

  let client = null;
  let replayTimer = null;

  const adapters = createDaemonAdapters({
    cfg,
    dispatchBrowserWake: effectiveBrowserDispatch,
    verifyReadState,
    scribeClient: effectiveScribeClient,
    fetchImpl,
    spawnImpl,
    budgetStore,
    modelProviderFn,
    extraAdapters,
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
    now,
    onAck: async (ack) => (client ? client.sendAck(ack) : false),
  });

  client = createOutboundWakeClient({
    relayUrl: cfg.relayUrl,
    wsUrl: cfg.wsUrl || null,
    preferEvents: cfg.preferEvents !== false,
    deviceIdentity,
    fetchImpl,
    webSocketFactory,
    allowInsecureLocalTest,
    onStatus: (st) => {
      if (typeof cfg.onStatus === 'function') cfg.onStatus(st);
    },
    getCursors: () => store.getAllCursors(),
    getPendingAcks: () => store.listPendingAcks(),
    onAckConfirmed: async (envelopeId, ack) => {
      await engine.confirmAck(ack || envelopeId);
    },
    onWakeEnvelope: (env) => engine.handleWakeEnvelope(env),
  });

  async function handleIpcMessage(msg) {
    if (msg?.type === 'health') return { ok: true, health: await engine.healthStatus() };
    if (msg?.type === 'helmian:spoke-wake-receipt' && ipcBridge) {
      const matched = ipcBridge.handleIpcReceipt(msg);
      return { ok: true, matched };
    }
    return { ok: false, error: 'unsupported IPC request' };
  }

  async function start() {
    await engine.replayPending();
    client.start();
    if (replayIntervalMs > 0) {
      replayTimer = setInterval(() => {
        engine.replayPending().catch(() => {});
        client.flushPendingAcks().catch(() => {});
      }, replayIntervalMs);
      replayTimer.unref?.();
    }
  }

  async function stop() {
    if (replayTimer) {
      clearInterval(replayTimer);
      replayTimer = null;
    }
    client.stop();
    ipcBridge?.close();
  }

  return {
    engine,
    client,
    adapters,
    ipcBridge,
    handleIpcMessage,
    start,
    stop,
    pollOnce: () => client.pollOnce(),
    healthStatus: () => engine.healthStatus(),
  };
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
    const logFile = join(stateDir, 'spoke-daemon.log');
    const logLine = (event, detail = {}) => {
      const line = `${new Date().toISOString()} [autonudge-spoke] ${event} ${JSON.stringify(detail)}\n`;
      try { appendFileSync(logFile, line, 'utf8'); } catch {}
      try { process.stderr.write(line); } catch {}
    };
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
      onReject: (info) => {
        logLine('ipc_rejected', info);
        audit.append({
          stage: 'ipc_rejected',
          tenantId: deviceIdentity.tenantId,
          deviceId: deviceIdentity.deviceId,
          outcome: 'rejected',
          reason: info.reason,
          detail: info,
        });
      },
      onMessage: async (msg) => {
        if (!runtime) return { ok: false, error: 'daemon starting' };
        return runtime.handleIpcMessage(msg);
      },
    });
    const ipcStarted = await ipcServer.start();
    const sessionFile = defaultIpcSessionFile(stateDir);
    await writeIpcSessionFile({
      sessionFile,
      ipcPath: ipcStarted.ipcPath,
      sessionSecret: ipcStarted.sessionSecret,
    });
    logLine('ipc_ready', { ipcPath: ipcStarted.ipcPath, sessionFile });

    cfg.onStatus = (st) => logLine('relay_status', st);
    runtime = createDaemonRuntime({
      cfg,
      deviceIdentity,
      store,
      audit,
      ipcServer,
      replayIntervalMs: Number(cfg.replayIntervalMs) || 30_000,
    });
    await runtime.start();
    logLine('started', { tenantId: deviceIdentity.tenantId, deviceId: deviceIdentity.deviceId, relayUrl: cfg.relayUrl, preferEvents: cfg.preferEvents !== false });

    const shutdown = async () => {
      await runtime.stop();
      await ipcServer.stop();
      await removeIpcSessionFile(sessionFile);
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }
}
