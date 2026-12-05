// Commercial AutoNudge Spoke Engine.
//
// End-to-end Guard-gated pipeline for every wake envelope:
//   1. wake_received (audit)
//   2. verifyWakeEnvelope (Ed25519 signature, keyId pin, aud, forbidden fields,
//      capability === 'wake.read', actionHash, exp/iat, tenant/device/seat binding)
//   3. replay guard (persisted BEFORE dispatch) & idempotency dedupe
//   4. verified (audit)
//   5. evaluateWakePolicy (off-by-default, kill switch, device revocation,
//      allowlists, per-seat/provider opt-in, quiet hours, rate limits, budget)
//      -> policy_decision (audit)
//   6. acquire durable busy lease + persist pendingQueue item
//      -> adapter_started (audit)
//   7. execute WakeAdapter.wake()
//      -> message_read (audit) -> reply_sent (audit)
//      -> advance durable cursor -> mark idempotency 'acked' -> enqueue & send ACK
//      -> release lease
//   On failure/crash/logged-out:
//      -> failed (audit) -> release lease -> keep in pendingQueue with backoff
//      (NEVER silently drops, NEVER ACKs as read).

import { randomUUID } from 'node:crypto';
import { verifyWakeEnvelope } from '../../hands-mcp/src/shared/wake-protocol.mjs';
import { createWakeAuditChain } from './audit-chain.mjs';
import { createDurableWakeStore, idempotencyKeyFor } from './durable-store.mjs';
import { defaultEnterprisePolicy, evaluateWakePolicy } from './guard-policy.mjs';

const RETRY_BASE_MS = 5_000;
const RETRY_CAP_MS = 300_000;
const MAX_RETRY_ATTEMPTS = 12;

export function createAutoNudgeEngine({
  tenantId,
  deviceId,
  relayPublicKeyX,
  relayKeyId = null,
  policy = defaultEnterprisePolicy(),
  store = createDurableWakeStore(),
  audit = createWakeAuditChain(),
  adapters = [],
  onAck = null,
  now = Date.now,
  ownerId = `spoke_${process.pid}_${randomUUID().slice(0, 8)}`,
} = {}) {
  if (!tenantId || !deviceId) throw new TypeError('tenantId and deviceId are required');
  let currentPolicy = { ...defaultEnterprisePolicy(), ...(policy || {}) };
  const adapterList = [...adapters];
  let lastWakeAt = null;
  let lastVerifiedAt = null;

  function findAdapter(provider, seatId) {
    return adapterList.find((a) => a.provider === provider && (typeof a.canWake !== 'function' || a.canWake(seatId))) || null;
  }

  function registerAdapter(adapter) {
    if (!adapter || typeof adapter.wake !== 'function' || !adapter.provider) {
      throw new TypeError('adapter must have provider and wake()');
    }
    adapterList.push(adapter);
    return adapterList.length;
  }

  /**
   * Idempotently record relay ACK confirmation (whether immediate via `onAck`
   * or deferred via `outboundClient.flushPendingAcks` on reconnect).
   * Guarantees the ACK is removed from outbox and the `acked` audit stage is
   * written AT MOST ONCE per envelopeId across process restarts.
   */
  async function confirmAck(ackOrEnvelopeId) {
    const envelopeId = typeof ackOrEnvelopeId === 'string' ? ackOrEnvelopeId : ackOrEnvelopeId?.envelopeId;
    if (!envelopeId) return { ok: false, duplicate: false };
    if (await store.hasConfirmedAck(envelopeId)) {
      await store.removeAck(envelopeId);
      return { ok: true, duplicate: true };
    }
    const pendingList = await store.listPendingAcks();
    const pending = pendingList.find((x) => x.envelopeId === envelopeId) || null;
    const meta = typeof ackOrEnvelopeId === 'object' && ackOrEnvelopeId ? { ...pending, ...ackOrEnvelopeId } : (pending || { envelopeId });
    const idempotencyKey = meta.idempotencyKey || (meta.seatId && meta.messageId ? idempotencyKeyFor({ tenantId, seatId: meta.seatId, messageId: meta.messageId }) : null);
    await store.markAckConfirmed(envelopeId, idempotencyKey);
    audit.append({
      stage: 'acked',
      correlationId: meta.correlationId || null,
      envelopeId,
      tenantId,
      deviceId,
      seatId: meta.seatId || null,
      provider: meta.provider || null,
      outcome: 'acked',
    });
    return { ok: true, duplicate: false };
  }

  async function dispatchVerified({ envelope, claims, idempotencyKey, attemptNumber = 0 }) {
    const { correlationId, envelopeId, seatId, provider, messageId } = claims;

    // Evaluate Guard policy (fresh per attempt so kill switch / quiet hours / revocation apply immediately).
    const rateWindow = await store.getRateWindow(seatId);
    const dailyBudget = await store.getDailyBudget();
    const decision = evaluateWakePolicy({
      policy: currentPolicy,
      claims,
      rateWindow,
      dailyBudget,
      now: now(),
    });
    audit.append({
      stage: 'policy_decision',
      correlationId,
      envelopeId,
      tenantId,
      deviceId,
      seatId,
      provider,
      outcome: decision.decision,
      reason: decision.reason,
    });
    if (!decision.allow) {
      if (decision.decision === 'defer') {
        await store.enqueuePending({
          envelopeId,
          idempotencyKey,
          envelope,
          claims,
          attempts: attemptNumber,
          nextRetryAt: now() + (decision.retryAfterMs || RETRY_BASE_MS),
          lastError: decision.reason,
        });
      } else {
        // Hard policy deny (disabled / killed / revoked / allowlist / capability): remove from pending, never ACK as read.
        await store.removePending(envelopeId);
      }
      return { ok: false, outcome: decision.decision, reason: decision.reason, correlationId };
    }

    const adapter = findAdapter(provider, seatId);
    if (!adapter) {
      audit.append({
        stage: 'failed',
        correlationId,
        envelopeId,
        tenantId,
        deviceId,
        seatId,
        provider,
        outcome: 'no-adapter',
        reason: `no WakeAdapter registered for ${provider}/${seatId}`,
      });
      await store.removePending(envelopeId);
      return { ok: false, outcome: 'failed', reason: 'no-adapter', correlationId };
    }

    // Acquire durable busy lease before starting adapter.
    const lease = await store.acquireLease(seatId, { ownerId, envelopeId });
    if (!lease.ok) {
      await store.enqueuePending({
        envelopeId,
        idempotencyKey,
        envelope,
        claims,
        attempts: attemptNumber,
        nextRetryAt: now() + RETRY_BASE_MS,
        lastError: 'seat-busy-lease',
      });
      return { ok: false, outcome: 'deferred', reason: 'seat-busy-lease', correlationId };
    }

    // Persist in pending queue BEFORE running adapter so a mid-run crash replays cleanly on restart.
    await store.enqueuePending({
      envelopeId,
      idempotencyKey,
      envelope,
      claims,
      attempts: attemptNumber + 1,
      nextRetryAt: now() + RETRY_BASE_MS,
      lastError: 'in-flight',
    });

    audit.append({
      stage: 'adapter_started',
      correlationId,
      envelopeId,
      tenantId,
      deviceId,
      seatId,
      provider,
      outcome: 'started',
      detail: { adapterId: adapter.id, attempt: attemptNumber + 1 },
    });

    let result;
    try {
      result = await adapter.wake(claims, { rawEnvelope: envelope, correlationId, now });
    } catch (err) {
      result = { ok: false, retryable: true, reason: 'adapter-exception', detail: err?.message || String(err) };
    } finally {
      await store.releaseLease(seatId, ownerId);
    }

    if (!result || !result.ok || result.messageRead !== true) {
      const reason = result?.ok && result?.messageRead !== true
        ? 'read-not-confirmed'
        : (result?.reason || 'adapter-failed');
      const retryable = result?.ok && result?.messageRead !== true
        ? true
        : result?.retryable !== false;
      audit.append({
        stage: 'failed',
        correlationId,
        envelopeId,
        tenantId,
        deviceId,
        seatId,
        provider,
        outcome: 'failed',
        reason,
        detail: result?.detail ?? null,
      });
      if (retryable && attemptNumber + 1 < MAX_RETRY_ATTEMPTS) {
        const delay = Math.min(RETRY_BASE_MS * (2 ** attemptNumber), RETRY_CAP_MS);
        await store.updatePendingRetry(envelopeId, {
          attempts: attemptNumber + 1,
          nextRetryAt: now() + delay,
          lastError: reason,
        });
      } else {
        await store.removePending(envelopeId);
      }
      return { ok: false, outcome: 'failed', reason, retryable, correlationId };
    }

    // Only record message_read / reply_sent and ACK AFTER confirmed adapter read state!
    audit.append({
      stage: 'message_read',
      correlationId,
      envelopeId,
      tenantId,
      deviceId,
      seatId,
      provider,
      outcome: 'read',
      detail: { messageId, receipt: result.receipt ?? null },
    });
    if (result.replySent === true) {
      audit.append({
        stage: 'reply_sent',
        correlationId,
        envelopeId,
        tenantId,
        deviceId,
        seatId,
        provider,
        outcome: 'sent',
        detail: result.detail ?? null,
      });
    }

    await store.recordWakeRate(seatId, 1);
    await store.advanceCursor(seatId, messageId);
    await store.markIdempotency(idempotencyKey, { state: 'acked', ackDelivered: false, correlationId, messageId, envelopeId });
    await store.removePending(envelopeId);
    lastWakeAt = new Date(now()).toISOString();

    const ackPayload = {
      envelopeId,
      correlationId,
      seatId,
      provider,
      messageId,
      idempotencyKey,
      status: result.replySent ? 'replied' : 'read',
    };
    await store.enqueueAck(ackPayload);
    if (typeof onAck === 'function') {
      try {
        const ok = await onAck(ackPayload);
        if (ok !== false) {
          await confirmAck(ackPayload);
        }
      } catch {
        // Stays in durable ackOutbox until reconnect flushes it.
      }
    }

    return {
      ok: true,
      outcome: result.replySent ? 'reply_sent' : 'message_read',
      correlationId,
      envelopeId,
      seatId,
      messageId,
      detail: result.detail ?? null,
    };
  }

  /**
   * Process one incoming signed wake envelope from the outbound relay channel.
   */
  async function handleWakeEnvelope(envelope) {
    // Stage 1: wake_received (always recorded, even for malformed/forged envelopes).
    let peekCorrelation = null;
    let peekEnvelopeId = null;
    try {
      if (envelope && typeof envelope.payload === 'string') {
        const raw = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'));
        if (typeof raw?.correlationId === 'string') peekCorrelation = raw.correlationId.slice(0, 128);
        if (typeof raw?.envelopeId === 'string') peekEnvelopeId = raw.envelopeId.slice(0, 128);
      }
    } catch {}

    audit.append({
      stage: 'wake_received',
      correlationId: peekCorrelation,
      envelopeId: peekEnvelopeId,
      tenantId,
      deviceId,
      outcome: 'received',
    });

    // Stage 2: Cryptographic + binding verification.
    const verified = verifyWakeEnvelope({
      publicKeyX: relayPublicKeyX,
      expectedKeyId: relayKeyId,
      envelope,
      expectedTenantId: tenantId,
      expectedDeviceId: deviceId,
      allowedSeats: currentPolicy.allowedSeats?.length ? currentPolicy.allowedSeats : null,
      now: now(),
    });
    if (!verified.ok) {
      audit.append({
        stage: 'rejected',
        correlationId: peekCorrelation,
        envelopeId: peekEnvelopeId,
        tenantId,
        deviceId,
        outcome: 'rejected',
        reason: `${verified.code}: ${verified.error}`,
      });
      return { ok: false, outcome: 'rejected', code: verified.code, reason: verified.error };
    }

    const { claims } = verified;
    const idempotencyKey = idempotencyKeyFor({
      tenantId: claims.tenantId,
      seatId: claims.seatId,
      messageId: claims.messageId,
    });

    // Duplicate suppression (idempotency check BEFORE replay claim so duplicate
    // redelivery of an already-acked message is cleanly suppressed & re-acked if needed).
    const prior = await store.getIdempotency(idempotencyKey);
    if (prior && prior.state === 'acked') {
      audit.append({
        stage: 'rejected',
        correlationId: claims.correlationId,
        envelopeId: claims.envelopeId,
        tenantId,
        deviceId,
        seatId: claims.seatId,
        provider: claims.provider,
        outcome: 'duplicate-suppressed',
        reason: 'idempotency-key-already-acked',
      });
      return { ok: true, outcome: 'duplicate-suppressed', correlationId: claims.correlationId };
    }

    // Durable replay check (nonce + envelopeId persisted BEFORE adapter starts).
    let replay;
    try {
      replay = await store.claimReplay({
        nonce: claims.nonce,
        envelopeId: claims.envelopeId,
        expMs: claims.exp * 1000,
      });
    } catch (err) {
      audit.append({
        stage: 'rejected',
        correlationId: claims.correlationId,
        envelopeId: claims.envelopeId,
        tenantId,
        deviceId,
        seatId: claims.seatId,
        provider: claims.provider,
        outcome: 'replay-store-error',
        reason: err.message,
      });
      return { ok: false, outcome: 'rejected', code: 'replay-store-error', reason: err.message };
    }
    if (!replay.ok) {
      audit.append({
        stage: 'rejected',
        correlationId: claims.correlationId,
        envelopeId: claims.envelopeId,
        tenantId,
        deviceId,
        seatId: claims.seatId,
        provider: claims.provider,
        outcome: 'replay-rejected',
        reason: replay.reason,
      });
      return { ok: false, outcome: 'rejected', code: replay.reason, reason: replay.reason };
    }

    lastVerifiedAt = new Date(now()).toISOString();
    audit.append({
      stage: 'verified',
      correlationId: claims.correlationId,
      envelopeId: claims.envelopeId,
      tenantId,
      deviceId,
      seatId: claims.seatId,
      provider: claims.provider,
      outcome: 'verified',
      detail: { messageId: claims.messageId, capability: claims.capability },
    });

    return dispatchVerified({ envelope, claims, idempotencyKey, attemptNumber: 0 });
  }

  /**
   * Replay due items from the durable pending queue (crash/restart/offline recovery).
   * Re-evaluates policy and runs adapters without re-tripping replay cache because
   * these items were already verified and claimed prior to the crash/deferral.
   */
  async function replayPending() {
    const due = await store.listDuePending();
    const results = [];
    // One dispatch per seat per pass: a backlog for one AI goes out one at a
    // time on later passes instead of a burst of tries in the same second.
    const seatsThisPass = new Set();
    for (const item of due) {
      const prior = await store.getIdempotency(item.idempotencyKey);
      if (prior && prior.state === 'acked') {
        await store.removePending(item.envelopeId);
        continue;
      }
      const seatKey = item.claims?.seatId ?? '';
      if (seatsThisPass.has(seatKey)) continue;
      seatsThisPass.add(seatKey);
      const r = await dispatchVerified({
        envelope: item.envelope,
        claims: item.claims,
        idempotencyKey: item.idempotencyKey,
        attemptNumber: item.attempts || 0,
      });
      results.push({ envelopeId: item.envelopeId, ...r });
    }
    return results;
  }

  function updatePolicy(patch) {
    currentPolicy = {
      ...currentPolicy,
      ...(patch || {}),
      seats: { ...currentPolicy.seats, ...(patch?.seats || {}) },
      providers: { ...currentPolicy.providers, ...(patch?.providers || {}) },
      quietHours: { ...currentPolicy.quietHours, ...(patch?.quietHours || {}) },
      rateLimits: { ...currentPolicy.rateLimits, ...(patch?.rateLimits || {}) },
      budget: { ...currentPolicy.budget, ...(patch?.budget || {}) },
    };
    return currentPolicy;
  }

  function setDeviceRevoked(revoked, reason = 'device-revoked') {
    currentPolicy.deviceRevoked = revoked === true;
    if (revoked) {
      audit.append({ stage: 'device_revoked', tenantId, deviceId, outcome: 'revoked', reason });
    }
  }

  async function healthStatus() {
    const storeStats = await store.snapshotStats();
    const adapterHealth = [];
    for (const a of adapterList) {
      try { adapterHealth.push(await a.checkHealth()); }
      catch (err) { adapterHealth.push({ ok: false, id: a.id, provider: a.provider, error: err.message }); }
    }
    return {
      ok: !currentPolicy.killed && !currentPolicy.deviceRevoked,
      tenantId,
      deviceId,
      enabled: currentPolicy.enabled === true,
      killed: currentPolicy.killed === true,
      deviceRevoked: currentPolicy.deviceRevoked === true,
      tcpListeners: 0, // invariant: commercial Spoke opens zero TCP listeners
      lastVerifiedAt,
      lastWakeAt,
      store: storeStats,
      adapters: adapterHealth,
    };
  }

  return {
    handleWakeEnvelope,
    replayPending,
    confirmAck,
    registerAdapter,
    listAdapters: () => [...adapterList],
    updatePolicy,
    setDeviceRevoked,
    healthStatus,
    getPolicy: () => ({ ...currentPolicy }),
    audit,
    store,
  };
}
