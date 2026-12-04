/**
 * Client-side sliding-window rate limiter to protect APIs and honor server 429 Retry-After responses.
 */

export interface ClientRateLimitConfig {
  requests: number;
  windowMs: number;
}

export interface ClientRateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

const buckets = new Map<string, number[]>();
const cooldowns = new Map<string, number>();

export const CLIENT_RATE_LIMITS = {
  READ: { requests: 60, windowMs: 60_000 },
  SEARCH: { requests: 25, windowMs: 60_000 },
  AUTH: { requests: 8, windowMs: 60_000 },
  MUTATION: { requests: 15, windowMs: 60_000 },
} as const satisfies Record<string, ClientRateLimitConfig>;

export function setEndpointCooldown(endpoint: string, retryAfterMs: number): void {
  if (retryAfterMs > 0) {
    cooldowns.set(endpoint, Date.now() + retryAfterMs);
  }
}

export function parseRetryAfterMs(retryAfterHeader: string | null | undefined): number {
  if (!retryAfterHeader) return 0;
  const seconds = Number(retryAfterHeader);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.round(seconds * 1000);
  }
  const targetDate = Date.parse(retryAfterHeader);
  if (!Number.isNaN(targetDate)) {
    return Math.max(0, targetDate - Date.now());
  }
  return 0;
}

export function checkClientRateLimit(
  endpoint: string,
  config: ClientRateLimitConfig = CLIENT_RATE_LIMITS.READ,
): ClientRateLimitResult {
  const now = Date.now();
  const cooldownUntil = cooldowns.get(endpoint) ?? 0;
  if (cooldownUntil > now) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: cooldownUntil - now,
    };
  }

  const windowStart = now - config.windowMs;
  const timestamps = (buckets.get(endpoint) ?? []).filter((ts) => ts > windowStart);

  if (timestamps.length >= config.requests) {
    const oldest = timestamps[0] ?? now;
    buckets.set(endpoint, timestamps);
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: Math.max(250, oldest + config.windowMs - now),
    };
  }

  timestamps.push(now);
  buckets.set(endpoint, timestamps);
  return {
    allowed: true,
    remaining: Math.max(0, config.requests - timestamps.length),
    retryAfterMs: 0,
  };
}

export function resetClientRateLimiter(): void {
  buckets.clear();
  cooldowns.clear();
}
