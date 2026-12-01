// Guard wake policy & enterprise controls for Commercial AutoNudge.
//
// Core principles:
// - Global AutoNudge is OFF by default (enabled: false).
// - Per-seat and per-provider explicit opt-in required.
// - Admin allowlists restrict tenants, seats, and providers.
// - Quiet hours, rate limits, daily caps, budget caps, kill switch, and device
//   revocation are enforced before any adapter starts.
// - Wake/read ('wake.read') is strictly separate from act/write: NO dangerous
//   action or mutating execution authority can EVER be inherited from a wake.

import { ALLOWED_WAKE_PROVIDERS, WAKE_CAPABILITY } from '../../hands-mcp/src/shared/wake-protocol.mjs';

export function defaultEnterprisePolicy() {
  return {
    enabled: false, // global AutoNudge OFF by default
    killed: false, // emergency global kill switch
    deviceRevoked: false,
    allowedTenants: [], // non-empty => strict allowlist
    allowedSeats: [], // non-empty => strict allowlist
    allowedProviders: [...ALLOWED_WAKE_PROVIDERS],
    seats: {}, // seatId -> { enabled: boolean, killed?: boolean, provider?: string, maxPerHour?: number, maxPerDay?: number, cooldownMs?: number }
    providers: Object.fromEntries(ALLOWED_WAKE_PROVIDERS.map((p) => [p, { enabled: false }])),
    quietHours: {
      enabled: false,
      startHour: 22, // 0..23
      endHour: 7, // 0..23
      tzOffsetMinutes: 0, // local offset from UTC (e.g. -420 for MT)
    },
    rateLimits: {
      cooldownMs: 30_000,
      maxPerHour: 30,
      maxPerDay: 200,
    },
    budget: {
      maxDailyUnits: 500,
    },
  };
}

export function isWithinQuietHours(quietHours, nowMs) {
  if (!quietHours || quietHours.enabled !== true) return false;
  const start = Number(quietHours.startHour);
  const end = Number(quietHours.endHour);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > 23 || end < 0 || end > 23) {
    return false;
  }
  if (start === end) return false;
  const offsetMs = (Number(quietHours.tzOffsetMinutes) || 0) * 60_000;
  const hour = new Date(nowMs + offsetMs).getUTCHours();
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

/**
 * Pure policy evaluation for a cryptographically verified wake envelope.
 * Returns { allow: boolean, decision: 'allow' | 'deny' | 'defer', reason: string, retryAfterMs?: number }.
 */
export function evaluateWakePolicy({
  policy,
  claims,
  rateWindow = null,
  dailyBudget = { spent: 0 },
  budgetUnits = 1,
  now = Date.now(),
} = {}) {
  const cfg = { ...defaultEnterprisePolicy(), ...(policy || {}) };

  // 1. Capability isolation — wake can NEVER grant execution or write authority.
  if (!claims || claims.capability !== WAKE_CAPABILITY) {
    return { allow: false, decision: 'deny', reason: 'capability-escalation-denied' };
  }

  // 2. Kill switch & device revocation beat everything.
  if (cfg.killed === true) {
    return { allow: false, decision: 'deny', reason: 'global-kill-switch' };
  }
  if (cfg.deviceRevoked === true) {
    return { allow: false, decision: 'deny', reason: 'device-revoked' };
  }

  // 3. Global AutoNudge OFF by default.
  if (cfg.enabled !== true) {
    return { allow: false, decision: 'deny', reason: 'autonudge-disabled' };
  }

  // 4. Admin allowlists.
  if (Array.isArray(cfg.allowedTenants) && cfg.allowedTenants.length > 0 && !cfg.allowedTenants.includes(claims.tenantId)) {
    return { allow: false, decision: 'deny', reason: 'tenant-not-allowlisted' };
  }
  if (Array.isArray(cfg.allowedSeats) && cfg.allowedSeats.length > 0 && !cfg.allowedSeats.includes(claims.seatId)) {
    return { allow: false, decision: 'deny', reason: 'seat-not-allowlisted' };
  }
  if (!Array.isArray(cfg.allowedProviders) || !cfg.allowedProviders.includes(claims.provider)) {
    return { allow: false, decision: 'deny', reason: 'provider-not-allowlisted' };
  }

  // 5. Per-provider & per-seat explicit opt-in.
  const providerCfg = cfg.providers?.[claims.provider];
  if (!providerCfg || providerCfg.enabled !== true) {
    return { allow: false, decision: 'deny', reason: 'provider-not-opted-in' };
  }
  const seatCfg = cfg.seats?.[claims.seatId];
  if (!seatCfg || seatCfg.enabled !== true) {
    return { allow: false, decision: 'deny', reason: 'seat-not-opted-in' };
  }
  if (seatCfg.killed === true) {
    return { allow: false, decision: 'deny', reason: 'seat-kill-switch' };
  }
  if (seatCfg.provider && seatCfg.provider !== claims.provider) {
    return { allow: false, decision: 'deny', reason: 'seat-provider-mismatch' };
  }

  // 6. Quiet hours (defer — do not drop, replay after quiet hours).
  if (isWithinQuietHours(cfg.quietHours, now)) {
    return { allow: false, decision: 'defer', reason: 'quiet-hours', retryAfterMs: 15 * 60_000 };
  }

  // 7. Rate limits (cooldown, hourly, daily).
  const iso = new Date(now).toISOString();
  const hourKey = iso.slice(0, 13);
  const dayKey = iso.slice(0, 10);
  const cooldownMs = Number.isFinite(seatCfg.cooldownMs) ? seatCfg.cooldownMs : cfg.rateLimits.cooldownMs;
  const maxPerHour = Number.isFinite(seatCfg.maxPerHour) ? seatCfg.maxPerHour : cfg.rateLimits.maxPerHour;
  const maxPerDay = Number.isFinite(seatCfg.maxPerDay) ? seatCfg.maxPerDay : cfg.rateLimits.maxPerDay;

  if (rateWindow) {
    const elapsed = now - Number(rateWindow.lastAt || 0);
    if (cooldownMs > 0 && rateWindow.lastAt && elapsed < cooldownMs) {
      return { allow: false, decision: 'defer', reason: 'seat-cooldown', retryAfterMs: Math.max(1000, cooldownMs - elapsed) };
    }
    const hourUsed = rateWindow.hourKey === hourKey ? Number(rateWindow.hourCount || 0) : 0;
    if (hourUsed >= maxPerHour) {
      return { allow: false, decision: 'defer', reason: 'hourly-rate-limit', retryAfterMs: 5 * 60_000 };
    }
    const dayUsed = rateWindow.dayKey === dayKey ? Number(rateWindow.dayCount || 0) : 0;
    if (dayUsed >= maxPerDay) {
      return { allow: false, decision: 'defer', reason: 'daily-rate-limit', retryAfterMs: 30 * 60_000 };
    }
  }

  // 8. Global daily budget cap.
  const maxDailyUnits = Number(cfg.budget?.maxDailyUnits ?? 500);
  const spent = dailyBudget?.dayKey === dayKey ? Number(dailyBudget.spent || 0) : 0;
  if (spent + budgetUnits > maxDailyUnits) {
    return { allow: false, decision: 'deny', reason: 'daily-budget-cap' };
  }

  return {
    allow: true,
    decision: 'allow',
    reason: 'guard-policy-allow-wake-read',
    grantedCapability: WAKE_CAPABILITY, // strictly wake.read ONLY
  };
}

/**
 * Guardrail helper ensuring a wake context can NEVER be used to authorize
 * any non-wake or mutating capability.
 */
export function assertWakeCapabilityOnly(requestedCapability) {
  if (requestedCapability !== WAKE_CAPABILITY) {
    throw new Error(`privilege escalation blocked: wake context only holds ${WAKE_CAPABILITY}, cannot authorize ${String(requestedCapability)}`);
  }
  return true;
}
