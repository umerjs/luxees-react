import { withCache } from "./_lib/cache";
import { getReadPrisma, isPrismaConfigured } from "./_lib/prisma";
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

function firstQueryValue(
  query: Record<string, string | string[] | undefined> | undefined,
  key: string,
): string | undefined {
  const raw = query?.[key];
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const ip = getClientIp(req.headers ?? {});
  const rate = await checkRateLimit(
    `ip:${ip}`,
    "api:products",
    RATE_LIMIT_TIERS.PUBLIC_READ,
  );
  applyRateLimitHeaders((k, v) => res.setHeader(k, v), rate);

  if (!rate.allowed) {
    return res.status(429).json({
      error: "Too many requests. Please try again later.",
      retryAfter: rate.retryAfter ?? 60,
    });
  }

  if (!isPrismaConfigured()) {
    return res.status(503).json({
      error: "Database is not configured.",
    });
  }

  const rawLimit = firstQueryValue(req.query, "limit");
  let take: number | undefined;
  if (rawLimit !== undefined) {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return res.status(400).json({ error: "Invalid limit query parameter." });
    }
    take = Math.min(parsed, 100);
  }

  const category = firstQueryValue(req.query, "category")?.trim();
  const search = firstQueryValue(req.query, "search")?.trim();
  const featuredRaw = firstQueryValue(req.query, "featured");
  const featured =
    featuredRaw === "true" ? true : featuredRaw === "false" ? false : undefined;

  const cacheKey = JSON.stringify({
    category: category ?? null,
    search: search?.toLowerCase() ?? null,
    featured: featured ?? null,
    take: take ?? null,
  });

  try {
    const categoryTag = category
      ? `products:category:${category.toLowerCase()}`
      : "products:all";

    const cached = await withCache(
      cacheKey,
      async () => {
        const db = getReadPrisma();
        const where: Record<string, unknown> = {};
        if (category && category !== "All") where.category = category;
        if (featured !== undefined) where.isFeatured = featured;
        if (search) {
          where.OR = [
            { name: { contains: search, mode: "insensitive" } },
            { category: { contains: search, mode: "insensitive" } },
          ];
        }

        const [rows, count] = await Promise.all([
          db.product.findMany({
            where,
            select: {
              id: true,
              name: true,
              slug: true,
              category: true,
              price: true,
              salePrice: true,
              saleEndsAt: true,
              imageUrl: true,
              mainImage: true,
              stock: true,
              isFeatured: true,
              isNewArrival: true,
              createdAt: true,
            },
            orderBy: { createdAt: "desc" },
            take,
          }),
          db.product.count({ where }),
        ]);

        return {
          products: rows.map((row) => ({
            ...row,
            price: Number(row.price),
            salePrice: row.salePrice === null ? null : Number(row.salePrice),
            saleEndsAt: row.saleEndsAt ? row.saleEndsAt.toISOString() : null,
            createdAt: row.createdAt.toISOString(),
          })),
          count,
        };
      },
      {
        namespace: "products:list",
        shardKey: category || "all",
        ttlSeconds: 60,
        l1TtlSeconds: 20,
        tags: ["products", categoryTag],
      },
    );

    res.setHeader(
      "Cache-Control",
      "public, s-maxage=60, stale-while-revalidate=300",
    );
    res.setHeader("X-Cache", cached.source.toUpperCase());
    res.setHeader("X-Cache-Shard", String(cached.shardIndex));
    return res.status(200).json(cached.data);
  } catch {
    return res.status(500).json({ error: "Unable to load products." });
  }
}
