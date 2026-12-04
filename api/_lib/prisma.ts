import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { Prisma, PrismaClient } from "../../generated/prisma/client";
import { getShardIndex, parseCsvList } from "./sharding";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  prismaReadClients?: PrismaClient[];
  prismaShardClients?: PrismaClient[];
  prismaReadCursor?: number;
  prismaMetrics?: PrismaMetrics;
};

export interface PrismaMetrics {
  totalQueries: number;
  slowQueries: number;
  errors: number;
  lastSlowQueryMs: number | null;
  lastSlowOperation: string | null;
}

const DEFAULT_SLOW_QUERY_MS = 250;
const RETRYABLE_PRISMA_CODES = new Set(["P2034", "P2024"]);
const RETRYABLE_PG_CODES = new Set(["40001", "40P01", "55P03"]);

function getMetricsStore(): PrismaMetrics {
  if (!globalForPrisma.prismaMetrics) {
    globalForPrisma.prismaMetrics = {
      totalQueries: 0,
      slowQueries: 0,
      errors: 0,
      lastSlowQueryMs: null,
      lastSlowOperation: null,
    };
  }
  return globalForPrisma.prismaMetrics;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function getConnectionString(): string | undefined {
  for (const candidate of [
    process.env.POSTGRES_PRISMA_URL,
    process.env.DATABASE_URL,
  ]) {
    if (candidate && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

function createPoolClient(connectionString: string): PrismaClient {
  const pool = new pg.Pool({
    connectionString,
    max: parsePositiveInt(process.env.PG_POOL_MAX, 10),
    idleTimeoutMillis: parsePositiveInt(process.env.PG_IDLE_TIMEOUT_MS, 20_000),
    connectionTimeoutMillis: parsePositiveInt(
      process.env.PG_CONNECTION_TIMEOUT_MS,
      10_000,
    ),
    statement_timeout: parsePositiveInt(
      process.env.PG_STATEMENT_TIMEOUT_MS,
      15_000,
    ),
  });

  const adapter = new PrismaPg(pool);
  const base = new PrismaClient({ adapter });
  const metrics = getMetricsStore();
  const slowMs = parsePositiveInt(
    process.env.PRISMA_SLOW_QUERY_MS,
    DEFAULT_SLOW_QUERY_MS,
  );

  return base.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const startedAt = performance.now();
          metrics.totalQueries += 1;
          try {
            const result = await query(args);
            const durationMs = performance.now() - startedAt;
            if (durationMs >= slowMs) {
              metrics.slowQueries += 1;
              metrics.lastSlowQueryMs = Math.round(durationMs);
              metrics.lastSlowOperation = `${model ?? "raw"}.${operation}`;
              console.warn(
                `[prisma] slow query ${metrics.lastSlowOperation} (${metrics.lastSlowQueryMs}ms)`,
              );
            }
            return result;
          } catch (error) {
            metrics.errors += 1;
            throw error;
          }
        },
      },
    },
  }) as unknown as PrismaClient;
}

export function isPrismaConfigured(): boolean {
  return Boolean(getConnectionString());
}

export function getPrisma(): PrismaClient {
  if (globalForPrisma.prisma) {
    return globalForPrisma.prisma;
  }

  const connectionString = getConnectionString();
  if (!connectionString) {
    throw new Error(
      "POSTGRES_PRISMA_URL or DATABASE_URL is required to initialize Prisma.",
    );
  }

  const client = createPoolClient(connectionString);
  globalForPrisma.prisma = client;
  return client;
}

export function getReadPrisma(): PrismaClient {
  const readUrls = parseCsvList(process.env.DATABASE_READ_URLS);
  if (readUrls.length === 0) {
    return getPrisma();
  }

  if (
    !globalForPrisma.prismaReadClients ||
    globalForPrisma.prismaReadClients.length !== readUrls.length
  ) {
    globalForPrisma.prismaReadClients = readUrls.map(createPoolClient);
  }

  const cursor = globalForPrisma.prismaReadCursor ?? 0;
  const index = cursor % globalForPrisma.prismaReadClients.length;
  globalForPrisma.prismaReadCursor = cursor + 1;
  return globalForPrisma.prismaReadClients[index];
}

export function getShardPrisma(shardKey: string): {
  client: PrismaClient;
  shardIndex: number;
  shardCount: number;
} {
  const shardUrls = parseCsvList(process.env.DATABASE_SHARD_URLS);
  if (shardUrls.length === 0) {
    return { client: getPrisma(), shardIndex: 0, shardCount: 1 };
  }

  if (
    !globalForPrisma.prismaShardClients ||
    globalForPrisma.prismaShardClients.length !== shardUrls.length
  ) {
    globalForPrisma.prismaShardClients = shardUrls.map(createPoolClient);
  }

  const shardIndex = getShardIndex(shardKey, shardUrls.length);
  return {
    client: globalForPrisma.prismaShardClients[shardIndex],
    shardIndex,
    shardCount: shardUrls.length,
  };
}

function isRetryableTransactionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") {
    if (RETRYABLE_PRISMA_CODES.has(code) || RETRYABLE_PG_CODES.has(code)) {
      return true;
    }
  }
  const cause = (error as { cause?: { code?: unknown } }).cause;
  return typeof cause?.code === "string" && RETRYABLE_PG_CODES.has(cause.code);
}

export async function withTransaction<T>(
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  options: {
    maxRetries?: number;
    isolationLevel?: Prisma.TransactionIsolationLevel;
    timeout?: number;
    maxWait?: number;
    client?: PrismaClient;
  } = {},
): Promise<T> {
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const client = options.client ?? getPrisma();

  for (let attempt = 0; ; attempt++) {
    try {
      return await client.$transaction(fn, {
        isolationLevel: options.isolationLevel,
        timeout: options.timeout ?? 10_000,
        maxWait: options.maxWait ?? 5_000,
      });
    } catch (error) {
      if (attempt >= maxRetries || !isRetryableTransactionError(error)) {
        throw error;
      }
      const delayMs = 25 * 2 ** attempt + Math.floor(Math.random() * 25);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export function getPrismaMetrics(): PrismaMetrics {
  return { ...getMetricsStore() };
}

export async function checkPrismaHealth(): Promise<{
  configured: boolean;
  status: "not_configured" | "connected" | "error";
  latencyMs?: number;
  readReplicas: number;
  shards: number;
}> {
  if (!isPrismaConfigured()) {
    return {
      configured: false,
      status: "not_configured",
      readReplicas: 0,
      shards: 0,
    };
  }

  const readReplicas = parseCsvList(process.env.DATABASE_READ_URLS).length;
  const shards = parseCsvList(process.env.DATABASE_SHARD_URLS).length;
  const startedAt = performance.now();

  try {
    await prisma.$queryRaw`SELECT 1`;
    return {
      configured: true,
      status: "connected",
      latencyMs: Math.round(performance.now() - startedAt),
      readReplicas,
      shards: Math.max(1, shards),
    };
  } catch {
    return {
      configured: true,
      status: "error",
      latencyMs: Math.round(performance.now() - startedAt),
      readReplicas,
      shards: Math.max(1, shards),
    };
  }
}

export const prisma = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const client = getPrisma();
    const value = Reflect.get(client, prop, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
});
