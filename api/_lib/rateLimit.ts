import { getShardedRedis } from "./cache";

export interface RateLimitConfig {
  requests: number;
  windowSeconds: number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
  retryAfter?: number;
  backend: "redis" | "memory";
}

export const RATE_LIMIT_TIERS = {
  PUBLIC_READ: { requests: 120, windowSeconds: 60 },
  PUBLIC_STRICT: { requests: 20, windowSeconds: 60 },
  ADMIN: { requests: 60, windowSeconds: 60 },
} as const satisfies Record<string, RateLimitConfig>;

const MAX_MEMORY_BUCKETS = 5_000;
const REDIS_FAILURE_THRESHOLD = 3;
const REDIS_RECOVERY_WINDOW_MS = 60_000;

const globalForLimiter = globalThis as unknown as {
  luxeeReactMemoryRateBuckets?: Map<string, number[]>;
  luxeeReactRedisFailures?: number;
  luxeeReactLastFailure?: number;
};

function getMemoryBuckets(): Map<string, number[]> {
  if (!globalForLimiter.luxeeReactMemoryRateBuckets) {
    globalForLimiter.luxeeReactMemoryRateBuckets = new Map();
  }
  return globalForLimiter.luxeeReactMemoryRateBuckets;
}

function isRedisCircuitOpen(): boolean {
  const last = globalForLimiter.luxeeReactLastFailure ?? 0;
  if (Date.now() - last > REDIS_RECOVERY_WINDOW_MS) {
    globalForLimiter.luxeeReactRedisFailures = 0;
    return false;
  }
  return (globalForLimiter.luxeeReactRedisFailures ?? 0) >= REDIS_FAILURE_THRESHOLD;
}

function recordRedisFailure(): void {
  globalForLimiter.luxeeReactRedisFailures =
    (globalForLimiter.luxeeReactRedisFailures ?? 0) + 1;
  globalForLimiter.luxeeReactLastFailure = Date.now();
}

export function getHeaderValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return value;
}

export function getClientIp(
  headers: Record<string, string | string[] | undefined>,
): string {
  const forwarded = getHeaderValue(headers, "x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return (
    getHeaderValue(headers, "cf-connecting-ip") ??
    getHeaderValue(headers, "x-real-ip") ??
    "127.0.0.1"
  );
}

function checkMemoryRateLimit(
  bucketKey: string,
  config: RateLimitConfig,
  nowSec: number,
): RateLimitResult {
  const buckets = getMemoryBuckets();
  const windowStart = nowSec - config.windowSeconds;
  const existing = (buckets.get(bucketKey) ?? []).filter(
    (ts) => ts > windowStart,
  );

  if (existing.length >= config.requests) {
    const oldest = existing[0] ?? nowSec;
    const resetAt = oldest + config.windowSeconds;
    buckets.set(bucketKey, existing);
    return {
      allowed: false,
      limit: config.requests,
      remaining: 0,
      resetAt,
      retryAfter: Math.max(1, resetAt - nowSec),
      backend: "memory",
    };
  }

  if (buckets.size >= MAX_MEMORY_BUCKETS && !buckets.has(bucketKey)) {
    const oldestBucket = buckets.keys().next().value;
    if (oldestBucket !== undefined) buckets.delete(oldestBucket);
  }

  existing.push(nowSec);
  buckets.set(bucketKey, existing);

  return {
    allowed: true,
    limit: config.requests,
    remaining: Math.max(0, config.requests - existing.length),
    resetAt: nowSec + config.windowSeconds,
    backend: "memory",
  };
}

export async function checkRateLimit(
  identifier: string,
  endpoint: string,
  config: RateLimitConfig = RATE_LIMIT_TIERS.PUBLIC_READ,
): Promise<RateLimitResult> {
  const nowSec = Math.floor(Date.now() / 1000);
  const bucketKey = `ratelimit:${endpoint}:${identifier}`;
  const { redis } = getShardedRedis(`${endpoint}:${identifier}`);

  if (!redis || isRedisCircuitOpen()) {
    return checkMemoryRateLimit(bucketKey, config, nowSec);
  }

  const windowStart = nowSec - config.windowSeconds;
  try {
    await redis.zremrangebyscore(bucketKey, 0, windowStart);
    const currentCount = await redis.zcard(bucketKey);

    if (currentCount >= config.requests) {
      const oldest = (await redis.zrange(bucketKey, 0, 0, {
        withScores: true,
      })) as Array<{ score: number; member: string }>;
      const resetAt =
        oldest.length > 0
          ? Math.ceil(oldest[0].score + config.windowSeconds)
          : nowSec + config.windowSeconds;

      return {
        allowed: false,
        limit: config.requests,
        remaining: 0,
        resetAt,
        retryAfter: Math.max(1, resetAt - nowSec),
        backend: "redis",
      };
    }

    const member = `${nowSec}:${crypto.randomUUID().slice(0, 8)}`;
    await redis.zadd(bucketKey, { score: nowSec, member });
    await redis.expire(bucketKey, config.windowSeconds + 10);

    return {
      allowed: true,
      limit: config.requests,
      remaining: Math.max(0, config.requests - currentCount - 1),
      resetAt: nowSec + config.windowSeconds,
      backend: "redis",
    };
  } catch {
    recordRedisFailure();
    return checkMemoryRateLimit(bucketKey, config, nowSec);
  }
}

export function applyRateLimitHeaders(
  setHeader: (name: string, value: string) => void,
  result: RateLimitResult,
): void {
  setHeader("X-RateLimit-Limit", String(result.limit));
  setHeader("X-RateLimit-Remaining", String(result.remaining));
  setHeader("X-RateLimit-Reset", String(result.resetAt));
  setHeader("X-RateLimit-Backend", result.backend);
  if (result.retryAfter !== undefined) {
    setHeader("Retry-After", String(result.retryAfter));
  }
}

export function resetMemoryRateLimiter(): void {
  getMemoryBuckets().clear();
  globalForLimiter.luxeeReactRedisFailures = 0;
  globalForLimiter.luxeeReactLastFailure = 0;
}
