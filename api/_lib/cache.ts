import { Redis } from "@upstash/redis";
import { buildShardKey, getShardIndex, parseCsvList } from "./sharding";

interface L1Entry<T = unknown> {
  value: T;
  expiresAt: number;
  tags: string[];
}

export interface CacheStats {
  l1Hits: number;
  l2Hits: number;
  misses: number;
  errors: number;
  l1Size: number;
  redisShards: number;
}

export interface CacheOptions {
  ttlSeconds?: number;
  l1TtlSeconds?: number;
  tags?: string[];
  shardKey?: string;
  namespace?: string;
}

const MAX_L1_ENTRIES = 500;
const DEFAULT_TTL_SECONDS = 120;
const TAG_SET_TTL_SECONDS = 86_400;

const globalForCache = globalThis as unknown as {
  luxeeReactL1Cache?: Map<string, L1Entry>;
  luxeeReactL1Tags?: Map<string, Set<string>>;
  luxeeReactInFlight?: Map<string, Promise<unknown>>;
  luxeeReactRedisShards?: Redis[];
  luxeeReactRedisSig?: string;
  luxeeReactCacheStats?: Omit<CacheStats, "l1Size" | "redisShards">;
};

function getL1Store(): Map<string, L1Entry> {
  if (!globalForCache.luxeeReactL1Cache) {
    globalForCache.luxeeReactL1Cache = new Map();
  }
  return globalForCache.luxeeReactL1Cache;
}

function getL1TagStore(): Map<string, Set<string>> {
  if (!globalForCache.luxeeReactL1Tags) {
    globalForCache.luxeeReactL1Tags = new Map();
  }
  return globalForCache.luxeeReactL1Tags;
}

function getInFlightStore(): Map<string, Promise<unknown>> {
  if (!globalForCache.luxeeReactInFlight) {
    globalForCache.luxeeReactInFlight = new Map();
  }
  return globalForCache.luxeeReactInFlight;
}

function getStatsStore(): Omit<CacheStats, "l1Size" | "redisShards"> {
  if (!globalForCache.luxeeReactCacheStats) {
    globalForCache.luxeeReactCacheStats = {
      l1Hits: 0,
      l2Hits: 0,
      misses: 0,
      errors: 0,
    };
  }
  return globalForCache.luxeeReactCacheStats;
}

function getRedisShardConfigs(): Array<{ url: string; token: string }> {
  const multi = parseCsvList(process.env.UPSTASH_REDIS_SHARDS);
  if (multi.length > 0) {
    const parsed = multi
      .map((entry) => {
        const [url, token] = entry.split("|").map((part) => part.trim());
        return url && token ? { url, token } : null;
      })
      .filter((item): item is { url: string; token: string } => item !== null);
    if (parsed.length > 0) return parsed;
  }

  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  return url && token ? [{ url, token }] : [];
}

export function getRedisShards(): Redis[] {
  const configs = getRedisShardConfigs();
  const signature = configs.map((c) => `${c.url}:${c.token.slice(0, 6)}`).join(",");

  if (
    globalForCache.luxeeReactRedisShards &&
    globalForCache.luxeeReactRedisSig === signature
  ) {
    return globalForCache.luxeeReactRedisShards;
  }

  const clients = configs.map((c) => new Redis({ url: c.url, token: c.token }));
  globalForCache.luxeeReactRedisShards = clients;
  globalForCache.luxeeReactRedisSig = signature;
  return clients;
}

export function getShardedRedis(routingKey: string): {
  redis: Redis | null;
  shardIndex: number;
  shardCount: number;
} {
  const shards = getRedisShards();
  if (shards.length === 0) {
    return { redis: null, shardIndex: 0, shardCount: 0 };
  }
  const shardIndex = getShardIndex(routingKey, shards.length);
  return { redis: shards[shardIndex], shardIndex, shardCount: shards.length };
}

function deleteL1Key(key: string): void {
  const l1 = getL1Store();
  const entry = l1.get(key);
  if (entry) {
    const tagStore = getL1TagStore();
    for (const tag of entry.tags) {
      tagStore.get(tag)?.delete(key);
    }
    l1.delete(key);
  }
}

function setL1<T>(key: string, value: T, ttlSeconds: number, tags: string[]): void {
  const l1 = getL1Store();
  if (l1.size >= MAX_L1_ENTRIES && !l1.has(key)) {
    const oldestKey = l1.keys().next().value;
    if (oldestKey !== undefined) deleteL1Key(oldestKey);
  }
  l1.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000, tags });
  const tagStore = getL1TagStore();
  for (const tag of tags) {
    let keys = tagStore.get(tag);
    if (!keys) {
      keys = new Set();
      tagStore.set(tag, keys);
    }
    keys.add(key);
  }
}

function getL1<T>(key: string): T | undefined {
  const l1 = getL1Store();
  const entry = l1.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    deleteL1Key(key);
    return undefined;
  }
  l1.delete(key);
  l1.set(key, entry);
  return entry.value as T;
}

export function resolveShardedCacheKey(
  rawKey: string,
  options: Pick<CacheOptions, "namespace" | "shardKey"> = {},
): { fullKey: string; shardIndex: number } {
  const namespace = options.namespace ?? "cache";
  const shards = getRedisShards();
  const shardIndex = getShardIndex(
    options.shardKey ?? rawKey,
    Math.max(1, shards.length),
  );
  return { fullKey: buildShardKey(namespace, shardIndex, rawKey), shardIndex };
}

export async function withCache<T>(
  rawKey: string,
  fetcher: () => Promise<T>,
  options: CacheOptions = {},
): Promise<{ data: T; source: "l1" | "l2" | "origin"; shardIndex: number }> {
  const ttlSeconds = Math.max(1, options.ttlSeconds ?? DEFAULT_TTL_SECONDS);
  const l1TtlSeconds = Math.max(
    1,
    Math.min(ttlSeconds, options.l1TtlSeconds ?? Math.min(ttlSeconds, 30)),
  );
  const tags = options.tags ?? [];
  const { fullKey, shardIndex } = resolveShardedCacheKey(rawKey, options);
  const stats = getStatsStore();

  const l1Hit = getL1<T>(fullKey);
  if (l1Hit !== undefined) {
    stats.l1Hits += 1;
    return { data: l1Hit, source: "l1", shardIndex };
  }

  const { redis } = getShardedRedis(options.shardKey ?? rawKey);
  if (redis) {
    try {
      const l2Hit = await redis.get<T>(fullKey);
      if (l2Hit !== null && l2Hit !== undefined) {
        stats.l2Hits += 1;
        setL1(fullKey, l2Hit, l1TtlSeconds, tags);
        return { data: l2Hit, source: "l2", shardIndex };
      }
    } catch {
      stats.errors += 1;
    }
  }

  const inFlight = getInFlightStore();
  const pending = inFlight.get(fullKey) as Promise<T> | undefined;
  if (pending) {
    return { data: await pending, source: "origin", shardIndex };
  }

  stats.misses += 1;
  const loadPromise = (async () => {
    const fresh = await fetcher();
    setL1(fullKey, fresh, l1TtlSeconds, tags);
    if (redis) {
      try {
        await redis.set(fullKey, fresh, { ex: ttlSeconds });
        if (tags.length > 0) {
          await Promise.all(
            tags.map(async (tag) => {
              const tagKey = `cache:tag:${tag}`;
              await redis.sadd(tagKey, fullKey);
              await redis.expire(tagKey, TAG_SET_TTL_SECONDS);
            }),
          );
        }
      } catch {
        stats.errors += 1;
      }
    }
    return fresh;
  })();

  inFlight.set(fullKey, loadPromise);
  try {
    return { data: await loadPromise, source: "origin", shardIndex };
  } finally {
    inFlight.delete(fullKey);
  }
}

export async function invalidateCacheTags(tags: string[]): Promise<number> {
  if (tags.length === 0) return 0;
  let invalidated = 0;

  const tagStore = getL1TagStore();
  for (const tag of tags) {
    const keys = tagStore.get(tag);
    if (keys) {
      for (const key of Array.from(keys)) {
        deleteL1Key(key);
        invalidated += 1;
      }
      tagStore.delete(tag);
    }
  }

  for (const redis of getRedisShards()) {
    try {
      for (const tag of tags) {
        const tagKey = `cache:tag:${tag}`;
        const members = await redis.smembers(tagKey);
        if (members.length > 0) {
          await redis.del(...members, tagKey);
          invalidated += members.length;
        } else {
          await redis.del(tagKey);
        }
      }
    } catch {
      getStatsStore().errors += 1;
    }
  }

  return invalidated;
}

export function clearL1Cache(): void {
  getL1Store().clear();
  getL1TagStore().clear();
}

export function getCacheStats(): CacheStats {
  return {
    ...getStatsStore(),
    l1Size: getL1Store().size,
    redisShards: getRedisShards().length,
  };
}
