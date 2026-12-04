import { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { logger } from "@/shared/lib/logger";
import { getErrorMessage } from "@/shared/lib/errors";
import {
  invalidateClientCache,
  readClientCache,
  writeClientCache,
} from "@/shared/lib/cache";

export const STALE_TIMES = {
  PRODUCTS: 5 * 60_000,
  CATEGORIES: 15 * 60_000,
  STORE_SETTINGS: 15 * 60_000,
  CART: 15_000,
  USER: 60_000,
} as const;

export const queryKeys = {
  products: {
    all: ["products"] as const,
    list: (filters?: Record<string, unknown>) =>
      ["products", "list", filters ?? {}] as const,
    detail: (slugOrId: string) => ["products", "detail", slugOrId] as const,
  },
  categories: ["categories"] as const,
  storeSettings: ["store-settings"] as const,
  cart: (userId?: string) => ["cart", userId ?? "guest"] as const,
};

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: STALE_TIMES.PRODUCTS,
      gcTime: 1000 * 60 * 60,
      retry: (failureCount, error) => {
        const msg = error instanceof Error ? error.message : "";
        if (error instanceof Error && error.name === "AbortError") return false;
        if (
          msg.includes("JWT") ||
          msg.includes("401") ||
          msg.includes("403") ||
          msg.includes("429")
        )
          return false;
        return failureCount < 2;
      },
      refetchOnWindowFocus: false,
      refetchOnMount: true,
      refetchOnReconnect: "always",
      networkMode: "offlineFirst",
    },
    mutations: {
      retry: false,
      networkMode: "online",
      onError: (error) => {
        logger.error("Mutation error", error);
        toast.error(getErrorMessage(error));
      },
    },
  },
});

const PERSISTABLE_ROOT_KEYS = new Set(["products", "categories", "store-settings"]);

// Hydrate & persist hot public catalog queries across reloads in browser contexts.
if (typeof window !== "undefined") {
  const snapshot = readClientCache<Array<{ queryKey: unknown[]; data: unknown }>>(
    "rq-snapshot-v1",
    "query-cache",
  );
  if (Array.isArray(snapshot)) {
    for (const entry of snapshot) {
      if (Array.isArray(entry.queryKey) && entry.data !== undefined) {
        queryClient.setQueryData(entry.queryKey, entry.data);
      }
    }
  }

  let persistTimer: number | undefined;
  queryClient.getQueryCache().subscribe(() => {
    if (persistTimer !== undefined) window.clearTimeout(persistTimer);
    persistTimer = window.setTimeout(() => {
      const entries = queryClient
        .getQueryCache()
        .getAll()
        .filter((query) => {
          const root = query.queryKey[0];
          return (
            typeof root === "string" &&
            PERSISTABLE_ROOT_KEYS.has(root) &&
            query.state.status === "success" &&
            query.state.data !== undefined
          );
        })
        .slice(0, 40)
        .map((query) => ({
          queryKey: [...query.queryKey],
          data: query.state.data,
        }));

      writeClientCache("rq-snapshot-v1", entries, STALE_TIMES.PRODUCTS, "query-cache");
    }, 400);
  });
}

/**
 * Invalidate all queries - useful after auth changes
 */
export function invalidateAllQueries() {
  invalidateClientCache(undefined, "query-cache");
  queryClient.invalidateQueries();
}

/**
 * Clear all cached data - useful on logout
 */
export function clearQueryCache() {
  invalidateClientCache(undefined, "query-cache");
  queryClient.clear();
}
