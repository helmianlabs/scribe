// Append-only, hash-chained AutoNudge Guard & Audit ledger.
// Records the full correlated lifecycle:
//   wake_received -> verified (or rejected) -> policy_decision
//   -> adapter_started -> message_read -> reply_sent / failed -> acked
// Every string field is redacted before hashing and writing.

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalJson, redactSecrets } from '../../hands-mcp/src/shared/wake-protocol.mjs';

export const AUDIT_STAGES = Object.freeze([
  'wake_received',
  'verified',
  'rejected',
  'policy_decision',
  'adapter_started',
  'message_read',
  'reply_sent',
  'failed',
  'acked',
  'ipc_rejected',
  'device_revoked',
]);

function deepRedact(value, depth = 0) {
  if (depth > 8) return '[depth-capped]';
  if (typeof value === 'string') return redactSecrets(value).slice(0, 1000);
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 32).map((v) => deepRedact(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(?:secret|token|apikey|api_key|password|authorization|privatekey|private_key)$/i.test(k)) {
        out[k] = '[redacted]';
      } else if (v !== undefined) {
        out[k] = deepRedact(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function createWakeAuditChain({ file = null, now = Date.now } = {}) {
  let prev = 'genesis';
  let seq = 0;
  const rows = [];

  if (file && existsSync(file)) {
    const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    for (const line of lines) {
      const parsed = JSON.parse(line);
      rows.push(parsed);
      prev = parsed.hash;
      seq = parsed.seq;
    }
  }
  if (file) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });

  function append({
    stage,
    correlationId = null,
    envelopeId = null,
    tenantId = null,
    deviceId = null,
    seatId = null,
    provider = null,
    outcome = null,
    reason = null,
    detail = null,
  } = {}) {
    if (!AUDIT_STAGES.includes(stage)) {
      throw new TypeError(`unsupported audit stage: ${String(stage)}`);
    }
    seq += 1;
    const base = {
      seq,
      at: new Date(now()).toISOString(),
      prev,
      stage,
      correlationId: correlationId ? String(correlationId).slice(0, 128) : null,
      envelopeId: envelopeId ? String(envelopeId).slice(0, 128) : null,
      tenantId: tenantId ? String(tenantId).slice(0, 128) : null,
      deviceId: deviceId ? String(deviceId).slice(0, 128) : null,
      seatId: seatId ? String(seatId).slice(0, 64) : null,
      provider: provider ? String(provider).slice(0, 64) : null,
      outcome: outcome ? String(outcome).slice(0, 64) : null,
      reason: reason ? redactSecrets(String(reason)).slice(0, 300) : null,
      ...(detail != null ? { detail: deepRedact(detail) } : {}),
    };
    const hash = createHash('sha256').update(canonicalJson(base), 'utf8').digest('hex');
    const row = Object.freeze({ ...base, hash });
    prev = hash;
    rows.push(row);
    if (file) appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    return row;
  }

  return {
    append,
    rows: () => [...rows],
    byCorrelation: (correlationId) => rows.filter((r) => r.correlationId === correlationId),
    lastHash: () => prev,
    seq: () => seq,
  };
}

/** Verify tamper-evidence of an entire hash-chained JSONL audit file or row list. */
export function verifyAuditChain(rowsOrFile) {
  let rows;
  if (typeof rowsOrFile === 'string') {
    if (!existsSync(rowsOrFile)) return { ok: true, count: 0 };
    rows = readFileSync(rowsOrFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } else {
    rows = Array.isArray(rowsOrFile) ? rowsOrFile : [];
  }
  let expectedPrev = 'genesis';
  let expectedSeq = 1;
  for (const row of rows) {
    if (row.seq !== expectedSeq) return { ok: false, error: `sequence mismatch at seq ${row.seq} (expected ${expectedSeq})` };
    if (row.prev !== expectedPrev) return { ok: false, error: `broken prev hash at seq ${row.seq}` };
    const { hash, ...rest } = row;
    const computed = createHash('sha256').update(canonicalJson(rest), 'utf8').digest('hex');
    if (hash !== computed) return { ok: false, error: `tampered hash at seq ${row.seq}` };
    expectedPrev = hash;
    expectedSeq += 1;
  }
  return { ok: true, count: rows.length, lastHash: expectedPrev };
}
