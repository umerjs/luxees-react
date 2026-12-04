import { getCacheStats } from "./_lib/cache";
import { checkPrismaHealth, getPrismaMetrics } from "./_lib/prisma";
import {
  applyRateLimitHeaders,
  checkRateLimit,
  getClientIp,
  RATE_LIMIT_TIERS,
} from "./_lib/rateLimit";

type VercelRequest = {
  query?: Record<string, string | string[] | undefined>;
  headers: Record<string, string | string[] | undefined>;
};

type VercelResponse = {
  setHeader: (name: string, value: string) => void;
  status: (code: number) => VercelResponse;
  json: (body: unknown) => void;
};

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const ip = getClientIp(req.headers ?? {});
  const rate = await checkRateLimit(
    `ip:${ip}`,
    "api:health",
    RATE_LIMIT_TIERS.PUBLIC_READ,
  );
  applyRateLimitHeaders((k, v) => res.setHeader(k, v), rate);

  if (!rate.allowed) {
    return res.status(429).json({
      error: "Too many requests. Please try again later.",
      retryAfter: rate.retryAfter ?? 60,
    });
  }

  const db = await checkPrismaHealth();
  return res.status(db.status === "error" ? 503 : 200).json({
    ok: db.status !== "error",
    prismaConfigured: db.configured,
    database: db.status,
    prisma: {
      latencyMs: db.latencyMs ?? null,
      readReplicas: db.readReplicas,
      shards: db.shards,
      metrics: getPrismaMetrics(),
    },
    cache: getCacheStats(),
  });
}
