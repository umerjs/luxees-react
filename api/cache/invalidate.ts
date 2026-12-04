import { invalidateCacheTags } from "../_lib/cache";
import {
  applyRateLimitHeaders,
  checkRateLimit,
  getClientIp,
  getHeaderValue,
  RATE_LIMIT_TIERS,
} from "../_lib/rateLimit";

type VercelRequest = {
  method?: string;
  body?: { tags?: string[] };
  headers: Record<string, string | string[] | undefined>;
};

type VercelResponse = {
  setHeader: (name: string, value: string) => void;
  status: (code: number) => VercelResponse;
  json: (body: unknown) => void;
};

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed." });
  }

  const ip = getClientIp(req.headers ?? {});
  const rate = await checkRateLimit(
    `ip:${ip}`,
    "api:cache-invalidate",
    RATE_LIMIT_TIERS.ADMIN,
  );
  applyRateLimitHeaders((k, v) => res.setHeader(k, v), rate);

  if (!rate.allowed) {
    return res.status(429).json({
      error: "Too many requests. Please try again later.",
      retryAfter: rate.retryAfter ?? 60,
    });
  }

  const secret = process.env.CACHE_INVALIDATION_SECRET?.trim();
  const auth = getHeaderValue(req.headers ?? {}, "authorization");
  if (!secret || auth !== `Bearer ${secret}`) {
    return res
      .status(401)
      .json({ error: "Unauthorized cache invalidation request." });
  }

  const tags =
    Array.isArray(req.body?.tags) && req.body.tags.length > 0
      ? req.body.tags
      : ["products"];
  const invalidatedEntries = await invalidateCacheTags(tags);

  return res.status(200).json({ ok: true, tags, invalidatedEntries });
}
