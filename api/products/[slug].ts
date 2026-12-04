import { withCache } from "../_lib/cache";
import { getReadPrisma, isPrismaConfigured } from "../_lib/prisma";
import {
  applyRateLimitHeaders,
  checkRateLimit,
  getClientIp,
  RATE_LIMIT_TIERS,
} from "../_lib/rateLimit";

type VercelRequest = {
  query?: Record<string, string | string[] | undefined>;
  headers: Record<string, string | string[] | undefined>;
};

type VercelResponse = {
  setHeader: (name: string, value: string) => void;
  status: (code: number) => VercelResponse;
  json: (body: unknown) => void;
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const ip = getClientIp(req.headers ?? {});
  const rate = await checkRateLimit(
    `ip:${ip}`,
    "api:product-detail",
    RATE_LIMIT_TIERS.PUBLIC_READ,
  );
  applyRateLimitHeaders((k, v) => res.setHeader(k, v), rate);

  if (!rate.allowed) {
    return res.status(429).json({
      error: "Too many requests. Please try again later.",
      retryAfter: rate.retryAfter ?? 60,
    });
  }

  const rawSlug = req.query?.slug;
  const slug = (Array.isArray(rawSlug) ? rawSlug[0] : rawSlug)?.trim();
  if (!slug) {
    return res.status(400).json({ error: "Product identifier is required." });
  }

  if (!isPrismaConfigured()) {
    return res.status(503).json({ error: "Database is not configured." });
  }

  try {
    const cached = await withCache(
      slug.toLowerCase(),
      async () => {
        const db = getReadPrisma();
        const where = UUID_RE.test(slug) ? { id: slug } : { slug };
        const product = await db.product.findUnique({
          where,
          include: {
            variants: { orderBy: { createdAt: "asc" } },
            images: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] },
          },
        });
        if (!product) {
          throw new Error("__PRODUCT_NOT_FOUND__");
        }
        return {
          ...product,
          price: Number(product.price),
          salePrice:
            product.salePrice === null ? null : Number(product.salePrice),
          saleEndsAt: product.saleEndsAt
            ? product.saleEndsAt.toISOString()
            : null,
          createdAt: product.createdAt.toISOString(),
          updatedAt: product.updatedAt.toISOString(),
          variants: product.variants.map((v) => ({
            ...v,
            priceAdjustment:
              v.priceAdjustment === null ? null : Number(v.priceAdjustment),
            createdAt: v.createdAt.toISOString(),
          })),
        };
      },
      {
        namespace: "products:detail",
        shardKey: slug.toLowerCase(),
        ttlSeconds: 120,
        l1TtlSeconds: 30,
        tags: ["products", `product:${slug.toLowerCase()}`],
      },
    ).catch((err: unknown) => {
      if (err instanceof Error && err.message === "__PRODUCT_NOT_FOUND__") {
        return null;
      }
      throw err;
    });

    if (!cached) {
      return res.status(404).json({ error: "Product not found." });
    }

    res.setHeader(
      "Cache-Control",
      "public, s-maxage=120, stale-while-revalidate=600",
    );
    res.setHeader("X-Cache", cached.source.toUpperCase());
    res.setHeader("X-Cache-Shard", String(cached.shardIndex));
    return res.status(200).json({ product: cached.data });
  } catch {
    return res.status(500).json({ error: "Unable to load product." });
  }
}
