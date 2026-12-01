// Durable AutoNudge state store for commercial Spoke reliability:
// - Durable cursor per seat (monotonic highest confirmed-read messageId)
// - Replay cache for nonces and envelopeIds (persisted BEFORE dispatch; fail closed)
// - Idempotency key registry (duplicate suppression across restarts)
// - Busy lease per seat (prevents overlapping wakes; auto-expires after crash)
// - Durable pending queue (at-least-once crash/restart replay; never silently drops)
// - Durable ACK outbox (retries ACK to relay after offline periods)

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const DEFAULT_LEASE_MS = 120_000;
const DEFAULT_IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PENDING_QUEUE = 500;
const MAX_ACK_OUTBOX = 500;

function emptyState() {
  return {
    version: 1,
    cursors: {}, // seatId -> highest messageId confirmed read/acked
    usedNonces: {}, // nonce -> expMs
    usedEnvelopes: {}, // envelopeId -> expMs
    idempotency: {}, // idempotencyKey -> { state, correlationId, messageId, at }
    leases: {}, // seatId -> { ownerId, envelopeId, acquiredAt, expiresAt }
    pendingQueue: [], // [{ envelope, receivedAt, attempts, nextRetryAt, lastError }]
    ackOutbox: [], // [{ envelopeId, correlationId, seatId, messageId, status, at }]
    confirmedAcks: {}, // envelopeId -> confirmedAtMs (prevents duplicate ACK & duplicate audit rows across restarts)
    rateWindows: {}, // seatId -> { lastAt, hourKey, hourCount, dayKey, dayCount }
    dailyBudget: { dayKey: '', spent: 0 },
  };
}

export function idempotencyKeyFor({ tenantId, seatId, messageId }) {
  return `${tenantId}:${seatId}:${messageId}`;
}

export function createDurableWakeStore({ path = null, now = Date.now, defaultLeaseMs = DEFAULT_LEASE_MS } = {}) {
  let state = emptyState();
  let loaded = !path;
  let flushChain = Promise.resolve();

  function prune() {
    const t = now();
    for (const [k, exp] of Object.entries(state.usedNonces)) if (exp <= t) delete state.usedNonces[k];
    for (const [k, exp] of Object.entries(state.usedEnvelopes)) if (exp <= t) delete state.usedEnvelopes[k];
    for (const [k, rec] of Object.entries(state.idempotency)) {
      if (t - Number(rec.at || 0) > DEFAULT_IDEMPOTENCY_TTL_MS) delete state.idempotency[k];
    }
    if (!state.confirmedAcks || typeof state.confirmedAcks !== 'object') state.confirmedAcks = {};
    for (const [k, at] of Object.entries(state.confirmedAcks)) {
      if (t - Number(at || 0) > DEFAULT_IDEMPOTENCY_TTL_MS) delete state.confirmedAcks[k];
    }
    for (const [seat, lease] of Object.entries(state.leases)) {
      if (Number(lease.expiresAt || 0) <= t) delete state.leases[seat];
    }
  }

  async function load() {
    if (loaded) return;
    try {
      const raw = JSON.parse(await readFile(path, 'utf8'));
      state = { ...emptyState(), ...(raw && typeof raw === 'object' ? raw : {}) };
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`durable wake store unreadable: ${e.message}`);
      state = emptyState();
    }
    loaded = true;
    prune();
  }

  async function flush() {
    if (!path) return;
    const snapshot = JSON.stringify(state, null, 2);
    const runWrite = async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      await writeFile(tmp, snapshot, { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, path);
    };
    flushChain = flushChain.then(runWrite, runWrite);
    await flushChain;
  }

  return {
    async init() { await load(); },

    /** Persist nonce + envelopeId BEFORE acting; fail closed if disk write fails. */
    async claimReplay({ nonce, envelopeId, expMs }) {
      await load();
      prune();
      if (state.usedNonces[nonce] || state.usedEnvelopes[envelopeId]) {
        return { ok: false, reason: state.usedNonces[nonce] ? 'replayed-nonce' : 'replayed-envelope' };
      }
      state.usedNonces[nonce] = expMs;
      state.usedEnvelopes[envelopeId] = expMs;
      try {
        await flush();
      } catch (e) {
        delete state.usedNonces[nonce];
        delete state.usedEnvelopes[envelopeId];
        throw new Error(`failed to persist replay guard: ${e.message}`);
      }
      return { ok: true };
    },

    async getIdempotency(key) {
      await load();
      prune();
      return state.idempotency[key] || null;
    },

    async markIdempotency(key, record) {
      await load();
      prune();
      state.idempotency[key] = { ...record, at: now() };
      await flush();
      return state.idempotency[key];
    },

    async getCursor(seatId) {
      await load();
      return Number(state.cursors[seatId] || 0);
    },

    async getAllCursors() {
      await load();
      return { ...state.cursors };
    },

    async advanceCursor(seatId, messageId) {
      await load();
      const cur = Number(state.cursors[seatId] || 0);
      if (messageId > cur) {
        state.cursors[seatId] = messageId;
        await flush();
      }
      return state.cursors[seatId] || 0;
    },

    async acquireLease(seatId, { ownerId, envelopeId, ttlMs = defaultLeaseMs } = {}) {
      await load();
      prune();
      const existing = state.leases[seatId];
      if (existing && existing.ownerId !== ownerId && existing.expiresAt > now()) {
        return { ok: false, holder: existing };
      }
      const t = now();
      state.leases[seatId] = { ownerId, envelopeId, acquiredAt: t, expiresAt: t + ttlMs };
      await flush();
      return { ok: true, lease: state.leases[seatId] };
    },

    async releaseLease(seatId, ownerId) {
      await load();
      const existing = state.leases[seatId];
      if (existing && (!ownerId || existing.ownerId === ownerId)) {
        delete state.leases[seatId];
        await flush();
      }
    },

    async enqueuePending(item) {
      await load();
      const idx = state.pendingQueue.findIndex((x) => x.envelopeId === item.envelopeId || x.idempotencyKey === item.idempotencyKey);
      if (idx >= 0) {
        state.pendingQueue[idx] = { ...state.pendingQueue[idx], ...item };
      } else {
        if (state.pendingQueue.length >= MAX_PENDING_QUEUE) {
          throw new Error('pending wake queue full');
        }
        state.pendingQueue.push({ attempts: 0, nextRetryAt: 0, receivedAt: now(), ...item });
      }
      await flush();
    },

    async updatePendingRetry(envelopeId, { attempts, nextRetryAt, lastError }) {
      await load();
      const hit = state.pendingQueue.find((x) => x.envelopeId === envelopeId);
      if (hit) {
        hit.attempts = attempts;
        hit.nextRetryAt = nextRetryAt;
        hit.lastError = lastError;
        await flush();
      }
    },

    async removePending(envelopeId) {
      await load();
      const before = state.pendingQueue.length;
      state.pendingQueue = state.pendingQueue.filter((x) => x.envelopeId !== envelopeId);
      if (state.pendingQueue.length !== before) await flush();
    },

    async listDuePending() {
      await load();
      const t = now();
      return state.pendingQueue.filter((x) => Number(x.nextRetryAt || 0) <= t).map((x) => ({ ...x }));
    },

    async listAllPending() {
      await load();
      return state.pendingQueue.map((x) => ({ ...x }));
    },

    async enqueueAck(ack) {
      await load();
      prune();
      if (state.confirmedAcks[ack.envelopeId]) return false;
      const alreadyQueued = state.ackOutbox.some((x) => x.envelopeId === ack.envelopeId
        || (ack.seatId && ack.messageId != null && x.seatId === ack.seatId && Number(x.messageId) === Number(ack.messageId)));
      if (!alreadyQueued) {
        if (state.ackOutbox.length >= MAX_ACK_OUTBOX) state.ackOutbox.shift();
        state.ackOutbox.push({ ...ack, at: now() });
        await flush();
        return true;
      }
      return false;
    },

    async removeAck(envelopeId) {
      await load();
      const before = state.ackOutbox.length;
      state.ackOutbox = state.ackOutbox.filter((x) => x.envelopeId !== envelopeId);
      if (state.ackOutbox.length !== before) await flush();
    },

    async hasConfirmedAck(envelopeId) {
      await load();
      prune();
      return Boolean(state.confirmedAcks[envelopeId]);
    },

    async markAckConfirmed(envelopeId, idempotencyKey = null) {
      await load();
      prune();
      const already = Boolean(state.confirmedAcks[envelopeId]);
      state.confirmedAcks[envelopeId] = state.confirmedAcks[envelopeId] || now();
      state.ackOutbox = state.ackOutbox.filter((x) => x.envelopeId !== envelopeId);
      if (idempotencyKey && state.idempotency[idempotencyKey]) {
        state.idempotency[idempotencyKey].ackDelivered = true;
      }
      await flush();
      return { alreadyConfirmed: already };
    },

    async listPendingAcks() {
      await load();
      return state.ackOutbox.map((x) => ({ ...x }));
    },

    async getRateWindow(seatId) {
      await load();
      return state.rateWindows[seatId] ? { ...state.rateWindows[seatId] } : null;
    },

    async recordWakeRate(seatId, budgetUnits = 1) {
      await load();
      const t = now();
      const iso = new Date(t).toISOString();
      const hourKey = iso.slice(0, 13);
      const dayKey = iso.slice(0, 10);
      const w = state.rateWindows[seatId] || {};
      state.rateWindows[seatId] = {
        lastAt: t,
        hourKey,
        hourCount: w.hourKey === hourKey ? (Number(w.hourCount) || 0) + 1 : 1,
        dayKey,
        dayCount: w.dayKey === dayKey ? (Number(w.dayCount) || 0) + 1 : 1,
      };
      if (state.dailyBudget.dayKey !== dayKey) state.dailyBudget = { dayKey, spent: 0 };
      state.dailyBudget.spent += Math.max(0, Number(budgetUnits) || 0);
      await flush();
      return { seat: state.rateWindows[seatId], dailyBudget: { ...state.dailyBudget } };
    },

    async getDailyBudget() {
      await load();
      const dayKey = new Date(now()).toISOString().slice(0, 10);
      if (state.dailyBudget.dayKey !== dayKey) return { dayKey, spent: 0 };
      return { ...state.dailyBudget };
    },

    async snapshotStats() {
      await load();
      prune();
      return {
        seatsTracked: Object.keys(state.cursors).length,
        activeLeases: Object.keys(state.leases).length,
        pendingQueueDepth: state.pendingQueue.length,
        pendingAckDepth: state.ackOutbox.length,
        confirmedAcksCount: Object.keys(state.confirmedAcks || {}).length,
        replayCacheSize: Object.keys(state.usedNonces).length,
      };
    },
  };
}
