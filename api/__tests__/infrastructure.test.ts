import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  clearL1Cache,
  getCacheStats,
  invalidateCacheTags,
  withCache,
} from "../_lib/cache";
import {
  checkPrismaHealth,
  getPrismaMetrics,
  getReadPrisma,
  getShardPrisma,
  withTransaction,
} from "../_lib/prisma";
import { checkRateLimit, resetMemoryRateLimiter } from "../_lib/rateLimit";
import { buildShardKey, getShardIndex, parseCsvList } from "../_lib/sharding";
import healthHandler from "../health";
import productsHandler from "../products";
import invalidateHandler from "../cache/invalidate";
import {
  getClientShardIndex,
  getPartitionedStorageKey,
  getShardRequestHeaders,
} from "../../src/shared/lib/sharding";
import {
  coalesceRequest,
  invalidateClientCache,
  readClientCache,
  writeClientCache,
} from "../../src/shared/lib/cache";
import {
  checkClientRateLimit,
  parseRetryAfterMs,
  resetClientRateLimiter,
  setEndpointCooldown,
} from "../../src/shared/lib/api/rateLimiter";

const globalWithPrisma = globalThis as unknown as {
  prisma?: unknown;
  prismaReadClients?: unknown;
  prismaShardClients?: unknown;
};

const originalEnv = {
  POSTGRES_PRISMA_URL: process.env.POSTGRES_PRISMA_URL,
  DATABASE_URL: process.env.DATABASE_URL,
  DATABASE_READ_URLS: process.env.DATABASE_READ_URLS,
  DATABASE_SHARD_URLS: process.env.DATABASE_SHARD_URLS,
  UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
  UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
  UPSTASH_REDIS_SHARDS: process.env.UPSTASH_REDIS_SHARDS,
  CACHE_INVALIDATION_SECRET: process.env.CACHE_INVALIDATION_SECRET,
};

function createMockRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown;
  const res = {
    setHeader(name: string, value: string) {
      headers[name] = value;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
    },
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getBody: () => body,
  };
  return res;
}

beforeEach(() => {
  clearL1Cache();
  resetMemoryRateLimiter();
  resetClientRateLimiter();
  invalidateClientCache();
  delete process.env.POSTGRES_PRISMA_URL;
  delete process.env.DATABASE_URL;
  delete process.env.DATABASE_READ_URLS;
  delete process.env.DATABASE_SHARD_URLS;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.UPSTASH_REDIS_SHARDS;
  delete process.env.CACHE_INVALIDATION_SECRET;
  delete globalWithPrisma.prisma;
  delete globalWithPrisma.prismaReadClients;
  delete globalWithPrisma.prismaShardClients;
});

afterEach(() => {
  clearL1Cache();
  resetMemoryRateLimiter();
  resetClientRateLimiter();
  invalidateClientCache();
  delete globalWithPrisma.prisma;
  delete globalWithPrisma.prismaReadClients;
  delete globalWithPrisma.prismaShardClients;
  for (const [k, v] of Object.entries(originalEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("luxee-react server sharding, cache, rate limit, and Prisma", () => {
  test("consistent hashing & CSV parser", () => {
    assert.equal(getShardIndex("women", 1), 0);
    const idx = getShardIndex("order-1", 4);
    assert.equal(idx, getShardIndex("order-1", 4));
    assert.ok(idx >= 0 && idx < 4);
    assert.equal(buildShardKey("products", 1, "k"), "shard:1:products:k");
    assert.deepEqual(parseCsvList(" a, , b "), ["a", "b"]);
  });

  test("L1 cache coalesces stampedes and invalidates by tag", async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { ok: true };
    };

    const [a, b] = await Promise.all([
      withCache("item-1", fetcher, {
        namespace: "products",
        shardKey: "women",
        tags: ["products", "cat:women"],
      }),
      withCache("item-1", fetcher, {
        namespace: "products",
        shardKey: "women",
        tags: ["products", "cat:women"],
      }),
    ]);

    assert.equal(calls, 1);
    assert.equal(a.source, "origin");
    assert.deepEqual(b.data, { ok: true });

    const hit = await withCache("item-1", fetcher, {
      namespace: "products",
      shardKey: "women",
      tags: ["products", "cat:women"],
    });
    assert.equal(hit.source, "l1");
    assert.equal(calls, 1);

    assert.equal(await invalidateCacheTags(["cat:women"]), 1);
    assert.ok(getCacheStats().l1Hits >= 1);
  });

  test("server sliding-window rate limiter blocks after limit", async () => {
    const cfg = { requests: 2, windowSeconds: 60 };
    assert.equal((await checkRateLimit("1.2.3.4", "ep", cfg)).allowed, true);
    assert.equal((await checkRateLimit("1.2.3.4", "ep", cfg)).allowed, true);
    const third = await checkRateLimit("1.2.3.4", "ep", cfg);
    assert.equal(third.allowed, false);
    assert.ok((third.retryAfter ?? 0) >= 1);
  });

  test("Prisma read/shard fallback, transaction retry, and API handlers work", async () => {
    const fakePrimary = { tag: "primary" };
    globalWithPrisma.prisma = fakePrimary;
    assert.equal(getReadPrisma(), fakePrimary);
    assert.equal(getShardPrisma("user-1").client, fakePrimary);

    let attempts = 0;
    const txRes = await withTransaction(async () => "ok", {
      maxRetries: 2,
      client: {
        $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error("conflict"), { code: "P2034" });
          }
          return fn({});
        },
      } as never,
    });
    assert.equal(txRes, "ok");
    assert.equal(attempts, 2);

    process.env.POSTGRES_PRISMA_URL = "postgresql://user:pass@localhost:5432/db";
    process.env.CACHE_INVALIDATION_SECRET = "secret-123";
    let dbCalls = 0;
    globalWithPrisma.prisma = {
      $queryRaw: async () => [{ "?column?": 1 }],
      product: {
        findMany: async () => {
          dbCalls += 1;
          return [];
        },
        count: async () => 0,
      },
    };

    const health = await checkPrismaHealth();
    assert.equal(health.status, "connected");
    assert.ok(typeof getPrismaMetrics().totalQueries === "number");

    const healthRes = createMockRes();
    await healthHandler({ headers: {} }, healthRes);
    assert.equal(healthRes.getStatus(), 200);
    assert.equal((healthRes.getBody() as Record<string, unknown>).ok, true);

    const prodRes1 = createMockRes();
    await productsHandler({ query: { limit: "5" }, headers: {} }, prodRes1);
    assert.equal(prodRes1.getStatus(), 200);
    assert.equal(prodRes1.getHeaders()["X-Cache"], "ORIGIN");

    const prodRes2 = createMockRes();
    await productsHandler({ query: { limit: "5" }, headers: {} }, prodRes2);
    assert.equal(prodRes2.getHeaders()["X-Cache"], "L1");
    assert.equal(dbCalls, 1);

    const invRes = createMockRes();
    await invalidateHandler(
      {
        method: "POST",
        headers: { authorization: "Bearer secret-123" },
        body: { tags: ["products"] },
      },
      invRes,
    );
    assert.equal(invRes.getStatus(), 200);
  });
});

describe("luxee-react client caching, sharding, and rate limiting", () => {
  test("client shard keys, local cache coalescing, and rate limiter work", async () => {
    const shardHeaders = getShardRequestHeaders("user-abc", 8);
    assert.equal(shardHeaders["X-Shard-Key"], "user-abc");
    assert.equal(
      shardHeaders["X-Shard-Id"],
      String(getClientShardIndex("user-abc", 8)),
    );
    assert.ok(
      getPartitionedStorageKey("catalog", "women", 4).startsWith(
        "luxee:catalog:p",
      ),
    );

    writeClientCache("k", { count: 42 }, 60_000, "test");
    assert.deepEqual(readClientCache("k", "test"), { count: 42 });

    let loads = 0;
    const [r1, r2] = await Promise.all([
      coalesceRequest(
        "req-1",
        async () => {
          loads += 1;
          await new Promise((r) => setTimeout(r, 5));
          return "done";
        },
        { ttlMs: 10_000, namespace: "test" },
      ),
      coalesceRequest(
        "req-1",
        async () => {
          loads += 1;
          return "done";
        },
        { ttlMs: 10_000, namespace: "test" },
      ),
    ]);
    assert.equal(loads, 1);
    assert.equal(r1, "done");
    assert.equal(r2, "done");

    assert.equal(
      checkClientRateLimit("ep", { requests: 1, windowMs: 60_000 }).allowed,
      true,
    );
    assert.equal(
      checkClientRateLimit("ep", { requests: 1, windowMs: 60_000 }).allowed,
      false,
    );
    setEndpointCooldown("ep2", 5000);
    assert.equal(checkClientRateLimit("ep2").allowed, false);
    assert.equal(parseRetryAfterMs("12"), 12000);
  });
});
