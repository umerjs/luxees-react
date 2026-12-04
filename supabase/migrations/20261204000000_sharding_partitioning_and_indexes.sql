-- Sharding helper, high-cardinality composite indexes, and partitioned analytics table

CREATE OR REPLACE FUNCTION public.get_shard_id(p_key uuid, p_shard_count integer DEFAULT 8)
RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_shard_count <= 1 THEN 0
    ELSE abs(hashtext(p_key::text)) % p_shard_count
  END;
$$;

CREATE INDEX IF NOT EXISTS idx_products_category_created_at
  ON public.products (category, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_products_featured_created_at
  ON public.products (is_featured, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_products_new_arrival_created_at
  ON public.products (is_new_arrival, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_products_stock
  ON public.products (stock);

CREATE INDEX IF NOT EXISTS idx_product_variants_stock
  ON public.product_variants (stock);

CREATE INDEX IF NOT EXISTS idx_cart_items_user_id
  ON public.cart_items (user_id);

CREATE INDEX IF NOT EXISTS idx_orders_status_created_at
  ON public.orders (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_payment_status_created_at
  ON public.orders (payment_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_discount_codes_active_valid_until
  ON public.discount_codes (active, valid_until);

CREATE TABLE IF NOT EXISTS public.sharded_analytics_events (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  shard_key uuid NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (shard_key, id)
) PARTITION BY HASH (shard_key);

CREATE TABLE IF NOT EXISTS public.sharded_analytics_events_p0
  PARTITION OF public.sharded_analytics_events FOR VALUES WITH (MODULUS 4, REMAINDER 0);
CREATE TABLE IF NOT EXISTS public.sharded_analytics_events_p1
  PARTITION OF public.sharded_analytics_events FOR VALUES WITH (MODULUS 4, REMAINDER 1);
CREATE TABLE IF NOT EXISTS public.sharded_analytics_events_p2
  PARTITION OF public.sharded_analytics_events FOR VALUES WITH (MODULUS 4, REMAINDER 2);
CREATE TABLE IF NOT EXISTS public.sharded_analytics_events_p3
  PARTITION OF public.sharded_analytics_events FOR VALUES WITH (MODULUS 4, REMAINDER 3);
