// Outbound-only TLS Relay Client for Commercial Spoke:
// - ZERO TCP listeners opened on the client machine.
// - Primary transport: outbound WSS (WebSocket over TLS) or persistent outbound
//   HTTPS SSE event subscription (GET /wake/v1/events) with mutual app-layer
//   Ed25519 device auth assertions — event-driven push, zero periodic model polling.
// - Automatic fallback: outbound HTTPS long-poll (POST /wake/v1/poll) only when
//   streaming endpoints are unavailable or blocked by a restrictive proxy.
// - Exponential backoff with full jitter; sends durable per-seat cursors on
//   subscribe/connect; flushes durable ACK outbox on reconnect.

import { sha256Hex } from '../../hands-mcp/src/shared/wake-protocol.mjs';

export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_CAP_MS = 60_000;

export function assertOutboundTlsUrl(urlString, { allowInsecureLocalTest = false } = {}) {
  const u = new URL(String(urlString));
  if (u.username || u.password) throw new Error('relay URL must not embed credentials');
  if (u.protocol === 'https:' || u.protocol === 'wss:') return u;
  if (allowInsecureLocalTest && (u.protocol === 'http:' || u.protocol === 'ws:') && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
    return u;
  }
  throw new Error(`commercial Spoke requires outbound TLS (https:// or wss://), got ${u.protocol}`);
}

export function computeJitteredBackoff(currentDelayMs, random = Math.random) {
  const waitMs = Math.round(currentDelayMs * (0.5 + random() * 0.5));
  const nextDelayMs = Math.min(currentDelayMs * 2, BACKOFF_CAP_MS);
  return { waitMs, nextDelayMs };
}

export function createOutboundWakeClient({
  relayUrl,
  wsUrl = null,
  preferEvents = true,
  deviceIdentity,
  getCursors = async () => ({}),
  onWakeEnvelope,
  getPendingAcks = async () => [],
  onAckConfirmed = async () => {},
  onStatus = () => {},
  fetchImpl = fetch,
  webSocketFactory = null,
  allowInsecureLocalTest = false,
  random = Math.random,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const httpsBase = assertOutboundTlsUrl(relayUrl, { allowInsecureLocalTest }).toString().replace(/\/+$/, '');
  const wsTarget = wsUrl ? assertOutboundTlsUrl(wsUrl, { allowInsecureLocalTest }).toString() : null;
  if (!deviceIdentity || typeof deviceIdentity.signAssertion !== 'function') {
    throw new TypeError('deviceIdentity with signAssertion() is required');
  }
  if (typeof onWakeEnvelope !== 'function') {
    throw new TypeError('onWakeEnvelope handler is required');
  }

  let stopped = false;
  let state = 'idle';
  let transport = wsTarget && webSocketFactory ? 'websocket' : (preferEvents ? 'sse' : 'long-poll');
  let delayMs = BACKOFF_BASE_MS;
  let timer = null;
  let activeCtrl = null;
  let activeWs = null;
  let lastConnectedAt = null;
  let lastError = null;
  let wsFailures = 0;
  const inFlightAcks = new Map(); // envelopeId -> Promise<boolean>
  const confirmedAckIds = new Set(); // bounded set of already-confirmed envelopeIds

  function rememberConfirmedAck(envelopeId) {
    if (!envelopeId) return;
    confirmedAckIds.add(envelopeId);
    if (confirmedAckIds.size > 2000) {
      const oldest = confirmedAckIds.values().next().value;
      if (oldest !== undefined) confirmedAckIds.delete(oldest);
    }
  }

  function setStatus(next, detail = {}) {
    state = next;
    onStatus({ state, transport, lastConnectedAt, lastError, ...detail });
  }

  async function signedPost(path, payload, signal) {
    const bodyText = JSON.stringify(payload);
    const assertion = deviceIdentity.signAssertion({
      method: 'POST',
      path,
      bodyHash: sha256Hex(bodyText),
    });
    return fetchImpl(`${httpsBase}${path}`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-helmian-tenant': deviceIdentity.tenantId,
        'x-helmian-device': deviceIdentity.deviceId,
        'x-helmian-device-auth': JSON.stringify(assertion),
      },
      body: bodyText,
      signal,
    });
  }

  async function sendAck(ack) {
    if (!ack || !ack.envelopeId) return false;
    if (confirmedAckIds.has(ack.envelopeId)) {
      await onAckConfirmed(ack.envelopeId, ack);
      return true;
    }
    if (inFlightAcks.has(ack.envelopeId)) {
      return inFlightAcks.get(ack.envelopeId);
    }
    const p = (async () => {
      const res = await signedPost('/wake/v1/ack', {
        envelopeId: ack.envelopeId,
        correlationId: ack.correlationId,
        seatId: ack.seatId,
        messageId: ack.messageId,
        status: ack.status || 'read',
      });
      if (res.ok) {
        rememberConfirmedAck(ack.envelopeId);
        await onAckConfirmed(ack.envelopeId, ack);
        return true;
      }
      return false;
    })();
    inFlightAcks.set(ack.envelopeId, p);
    try {
      return await p;
    } finally {
      inFlightAcks.delete(ack.envelopeId);
    }
  }

  async function flushPendingAcks() {
    const list = await getPendingAcks();
    for (const ack of list) {
      if (stopped) return;
      try { await sendAck(ack); } catch { break; }
    }
  }

  async function runLongPollOnce() {
    if (stopped) return;
    setStatus('connecting');
    await flushPendingAcks();
    const cursors = await getCursors();
    activeCtrl = new AbortController();
    const res = await signedPost('/wake/v1/poll', { cursors }, activeCtrl.signal);
    if (res.status === 401 || res.status === 403) {
      lastError = `relay rejected device (${res.status})`;
      setStatus('revoked_or_unauthorized', { status: res.status });
      stopped = true;
      return;
    }
    if (!res.ok) {
      throw new Error(`relay poll HTTP ${res.status}`);
    }
    lastConnectedAt = new Date().toISOString();
    lastError = null;
    delayMs = BACKOFF_BASE_MS;
    setStatus('connected');
    const data = await res.json();
    const envelopes = Array.isArray(data?.envelopes) ? data.envelopes : (data?.envelope ? [data.envelope] : []);
    for (const env of envelopes) {
      if (stopped) break;
      await onWakeEnvelope(env);
    }
    await flushPendingAcks();
  }

  async function runSseOnce() {
    if (stopped) return;
    setStatus('connecting');
    await flushPendingAcks();
    const cursors = await getCursors();
    const assertion = deviceIdentity.signAssertion({ method: 'GET', path: '/wake/v1/events' });
    activeCtrl = new AbortController();
    const res = await fetchImpl(`${httpsBase}/wake/v1/events`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        accept: 'text/event-stream',
        'x-helmian-tenant': deviceIdentity.tenantId,
        'x-helmian-device': deviceIdentity.deviceId,
        'x-helmian-device-auth': JSON.stringify(assertion),
        'x-helmian-cursors': JSON.stringify(cursors || {}),
      },
      signal: activeCtrl.signal,
    });
    if (res.status === 401 || res.status === 403) {
      lastError = `relay rejected device (${res.status})`;
      setStatus('revoked_or_unauthorized', { status: res.status });
      stopped = true;
      return;
    }
    const contentType = res.headers && typeof res.headers.get === 'function'
      ? String(res.headers.get('content-type') || '')
      : '';
    if (res.status === 404 || res.status === 405 || res.status === 501 || (res.ok && !/text\/event-stream/i.test(contentType))) {
      // Relay does not expose SSE yet -> gracefully fall back to HTTPS long-poll.
      transport = 'long-poll';
      return runLongPollOnce();
    }
    if (!res.ok) {
      throw new Error(`relay events HTTP ${res.status}`);
    }
    lastConnectedAt = new Date().toISOString();
    lastError = null;
    delayMs = BACKOFF_BASE_MS;
    setStatus('connected');

    if (!res.body || typeof res.body.getReader !== 'function') {
      transport = 'long-poll';
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    async function processFrame(frameText) {
      if (stopped) return;
      let eventType = 'message';
      const dataLines = [];
      for (const rawLine of frameText.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith(':')) continue;
        if (rawLine.startsWith('event:')) eventType = rawLine.slice(6).trim();
        else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart());
      }
      if (!dataLines.length) return;
      if (eventType !== 'wake' && eventType !== 'message') return;
      let parsed;
      try { parsed = JSON.parse(dataLines.join('\n')); } catch { return; }
      const env = parsed?.envelope || parsed;
      if (env && typeof env === 'object' && typeof env.payload === 'string' && typeof env.signature === 'string') {
        await onWakeEnvelope(env);
        await flushPendingAcks();
      }
    }

    try {
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          await processFrame(frame);
        }
      }
      if (buffer.trim()) await processFrame(buffer);
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }

  function runLoop() {
    if (stopped) return;
    if (transport === 'websocket' && wsTarget && webSocketFactory) {
      openWebSocket();
      return;
    }
    const step = transport === 'sse' ? runSseOnce() : runLongPollOnce();
    step.then(
      () => {
        if (!stopped) timer = setTimer(runLoop, 10);
      },
      (err) => {
        if (stopped) return;
        lastError = err?.message || String(err);
        const { waitMs, nextDelayMs } = computeJitteredBackoff(delayMs, random);
        delayMs = nextDelayMs;
        setStatus('backoff', { retryInMs: waitMs, error: lastError });
        timer = setTimer(runLoop, waitMs);
      },
    );
  }

  async function openWebSocket() {
    if (stopped) return;
    setStatus('connecting');
    try {
      const cursors = await getCursors();
      const assertion = deviceIdentity.signAssertion({ method: 'GET', path: '/wake/v1/stream' });
      const ws = webSocketFactory(wsTarget, {
        headers: {
          'x-helmian-tenant': deviceIdentity.tenantId,
          'x-helmian-device': deviceIdentity.deviceId,
          'x-helmian-device-auth': JSON.stringify(assertion),
        },
      });
      activeWs = ws;
      ws.onopen = async () => {
        wsFailures = 0;
        delayMs = BACKOFF_BASE_MS;
        lastConnectedAt = new Date().toISOString();
        lastError = null;
        setStatus('connected');
        ws.send(JSON.stringify({ type: 'hello', cursors }));
        await flushPendingAcks();
      };
      ws.onmessage = async (ev) => {
        let msg;
        try { msg = JSON.parse(String(ev?.data ?? ev)); } catch { return; }
        if (msg?.type === 'wake' && msg.envelope) {
          await onWakeEnvelope(msg.envelope);
          await flushPendingAcks();
        } else if (msg?.type === 'ping') {
          try { ws.send(JSON.stringify({ type: 'pong' })); } catch {}
        }
      };
      ws.onerror = () => {};
      ws.onclose = (ev) => {
        activeWs = null;
        if (stopped) return;
        const code = ev?.code;
        if (code === 4401 || code === 4403) {
          lastError = `relay closed device stream (${code})`;
          setStatus('revoked_or_unauthorized', { code });
          stopped = true;
          return;
        }
        wsFailures += 1;
        if (wsFailures >= 2) {
          // Graceful fallback to HTTPS long-poll (e.g. restrictive enterprise proxy).
          transport = 'long-poll';
        }
        const { waitMs, nextDelayMs } = computeJitteredBackoff(delayMs, random);
        delayMs = nextDelayMs;
        setStatus('backoff', { retryInMs: waitMs, code });
        timer = setTimer(runLoop, waitMs);
      };
    } catch (err) {
      wsFailures += 1;
      transport = 'long-poll';
      lastError = err?.message || String(err);
      const { waitMs, nextDelayMs } = computeJitteredBackoff(delayMs, random);
      delayMs = nextDelayMs;
      setStatus('backoff', { retryInMs: waitMs, error: lastError });
      timer = setTimer(runLoop, waitMs);
    }
  }

  return {
    start() {
      stopped = false;
      runLoop();
    },
    async pollOnce() {
      return runLongPollOnce();
    },
    sendAck,
    flushPendingAcks,
    stop() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
      try { activeCtrl?.abort(); } catch {}
      try { activeWs?.close(1000, 'spoke-stop'); } catch {}
      activeWs = null;
      setStatus('stopped');
    },
    status() {
      return { state, transport, lastConnectedAt, lastError };
    },
  };
}
