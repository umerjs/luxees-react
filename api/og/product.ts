import { withCache } from "../_lib/cache";
import {
  applyRateLimitHeaders,
  checkRateLimit,
  getClientIp,
  RATE_LIMIT_TIERS,
} from "../_lib/rateLimit";

type VercelRequest = {
  query: Record<string, string | string[] | undefined>;
  headers: Record<string, string | string[] | undefined>;
};

type VercelResponse = {
  setHeader: (name: string, value: string) => void;
  status: (code: number) => VercelResponse;
  send: (body: string) => void;
  end: () => void;
};

const SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || "";
const SUPABASE_ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  process.env.SUPABASE_PUBLISHABLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  "";

const FALLBACK_IMAGE = "/og-image.jpg";
const SITE_NAME = "LUXEES Premium Fashion";
const SITE_DESCRIPTION =
  "Discover premium fashion at LUXEES - Pakistan's leading luxury fashion destination";
const SITE_URL = process.env.SITE_URL || "https://luxee-store.vercel.app";

// Comprehensive regex for standard crawlers + WhatsApp/Social media
const CRAWLER_REGEX =
  /facebookexternalhit|facebot|twitterbot|linkedinbot|slackbot|telegrambot|whatsapp|discordbot|pinterest|redditbot|bingbot|googlebot|applebot|skypeuripreview|embedly|crawler|spider|bot/i;

const escapeHtml = (s: string) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// Optimized for WhatsApp: Images must be < 300KB.
// Quality set to 75 to ensure the preview never fails to load on cellular data.
const getImageOptimizedUrl = (url: string): string => {
  if (!url || url.startsWith("/")) return url;
  if (url.includes("supabase.co") && !url.includes("width=")) {
    const separator = url.includes("?") ? "&" : "?";
    return `${url}${separator}width=1200&height=1200&quality=75&resize=contain`;
  }
  return url;
};

// Extremely lightweight HTML builder optimized strictly for crawlers
const buildHtml = (params: {
  title: string;
  description: string;
  image: string;
  url: string;
  price?: number;
  currency?: string;
  availability?: string;
}) => {
  const {
    title,
    description,
    image,
    url,
    price,
    currency = "PKR",
    availability,
  } = params;

  const t = escapeHtml(title);
  const d = escapeHtml(description);
  const i = escapeHtml(getImageOptimizedUrl(image));
  const u = escapeHtml(url);

  // Checking image extension to satisfy strict WhatsApp caching rules
  const imageType = i.toLowerCase().endsWith(".png")
    ? "image/png"
    : "image/jpeg";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${t}</title>
  <meta name="description" content="${d}">
  
  <meta property="og:type" content="product">
  <meta property="og:site_name" content="${escapeHtml(SITE_NAME)}">
  <meta property="og:title" content="${t}">
  <meta property="og:description" content="${d}">
  <meta property="og:url" content="${u}">
  <meta property="og:image" content="${i}">
  <meta property="og:image:secure_url" content="${i}">
  <meta property="og:image:type" content="${imageType}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="1200">
  <meta property="og:image:alt" content="${t}">
  <meta property="og:locale" content="en_US">
  
  ${price !== undefined ? `<meta property="product:price:amount" content="${price}">` : ""}
  <meta property="product:price:currency" content="${currency}">
  ${availability ? `<meta property="product:availability" content="${availability}">` : ""}

  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${t}">
  <meta name="twitter:description" content="${d}">
  <meta name="twitter:image" content="${i}">

  <meta http-equiv="refresh" content="0; url=${u}">
</head>
<body>
  <script>
    if (!${CRAWLER_REGEX.toString()}.test(navigator.userAgent)) {
      window.location.replace(${JSON.stringify(url)});
    }
  </script>
</body>
</html>`;
};

// Helper for clean fetch calls
const fetchSupabase = async (endpoint: string) => {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${endpoint}`, {
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) return null;
  return res.json();
};

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const ip = getClientIp(req.headers ?? {});
  const rate = await checkRateLimit(
    `ip:${ip}`,
    "api:og-product",
    RATE_LIMIT_TIERS.PUBLIC_READ,
  );
  applyRateLimitHeaders((k, v) => res.setHeader(k, v), rate);
  if (!rate.allowed) {
    res.setHeader("Content-Type", "application/json");
    return res
      .status(429)
      .send(JSON.stringify({ error: "Too many requests." }));
  }

  const id = (req.query.id as string) || "";
  const ua = String(req.headers["user-agent"] || "");
  const host = String(
    req.headers["x-forwarded-host"] || req.headers.host || SITE_URL,
  );
  const proto = String(req.headers["x-forwarded-proto"] || "https");
  const productUrl = `${proto}://${host}/products/${encodeURIComponent(id)}`;

  // 1. FAST EXIT: Bounce real users instantly to your SPA
  if (!CRAWLER_REGEX.test(ua) || !id) {
    res.setHeader("Location", productUrl);
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    return res.status(302).end();
  }

  try {
    const cached = await withCache(
      `og:${id}`,
      async () => {
        const [productData, imagesData] = await Promise.all([
          fetchSupabase(`products?id=eq.${encodeURIComponent(id)}&select=*`),
          fetchSupabase(
            `product_images?product_id=eq.${encodeURIComponent(id)}&select=image_url&order=position.asc&limit=1`,
          ),
        ]);
        return { productData, imagesData };
      },
      {
        namespace: "og:product",
        shardKey: id,
        ttlSeconds: 300,
        l1TtlSeconds: 60,
        tags: ["products", `product:${id}`],
      },
    );
    res.setHeader("X-Cache", cached.source.toUpperCase());
    const { productData, imagesData } = cached.data;

    const product =
      Array.isArray(productData) && productData.length > 0
        ? productData[0]
        : null;
    const fallbackImages = Array.isArray(imagesData)
      ? imagesData.map((img: any) => img.image_url).filter(Boolean)
      : [];

    // Determine absolute image URL
    let image = `${SITE_URL}${FALLBACK_IMAGE}`;
    if (product?.image_url) {
      image = product.image_url.startsWith("http")
        ? product.image_url
        : `${SITE_URL}${product.image_url}`;
    } else if (fallbackImages.length > 0) {
      image = fallbackImages[0].startsWith("http")
        ? fallbackImages[0]
        : `${SITE_URL}${fallbackImages[0]}`;
    }

    const title = product
      ? `${product.name} | ${SITE_NAME}`.substring(0, 60)
      : `Product Not Found | ${SITE_NAME}`;

    const description = product?.description
      ? product.description.substring(0, 150).trim() + "..."
      : SITE_DESCRIPTION;

    const availability = product
      ? product.stock > 0
        ? "in stock"
        : "out of stock"
      : undefined;

    const html = buildHtml({
      title,
      description,
      image,
      url: productUrl,
      price: product?.price,
      currency: product?.currency || "PKR",
      availability,
    });

    // 3. VERCEL EDGE CACHE: Replaces the manual in-memory cache.
    // This tells Vercel's Edge Network to cache this HTML string for 24 hours globally.
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader(
      "Cache-Control",
      product
        ? "public, s-maxage=86400, stale-while-revalidate=3600"
        : "public, s-maxage=300",
    );
    res.setHeader("Vary", "User-Agent");

    return res.status(product ? 200 : 404).send(html);
  } catch (err) {
    console.error("[OG] OG generation error:", err);

    // Ultra-fast error fallback
    const fallbackHtml = buildHtml({
      title: SITE_NAME,
      description: SITE_DESCRIPTION,
      image: `${SITE_URL}${FALLBACK_IMAGE}`,
      url: SITE_URL,
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, s-maxage=300");
    return res.status(200).send(fallbackHtml);
  }
}
