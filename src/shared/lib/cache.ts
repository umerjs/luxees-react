import { getPartitionedStorageKey } from "./sharding";

interface CacheEnvelope<T> {
  value: T;
  expiresAt: number;
}

const memoryCache = new Map<string, CacheEnvelope<unknown>>();
const inFlightRequests = new Map<string, Promise<unknown>>();
const MAX_MEMORY_ENTRIES = 300;

function hasLocalStorage(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
  } catch {
    return false;
  }
}

export function readClientCache<T>(key: string, namespace = "app"): T | undefined {
  const fullKey = getPartitionedStorageKey(namespace, key);
  const now = Date.now();

  const mem = memoryCache.get(fullKey);
  if (mem) {
    if (mem.expiresAt > now) {
      return mem.value as T;
    }
    memoryCache.delete(fullKey);
  }

  if (!hasLocalStorage()) return undefined;
  try {
    const raw = window.localStorage.getItem(fullKey);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as CacheEnvelope<T>;
    if (!parsed || typeof parsed.expiresAt !== "number" || parsed.expiresAt <= now) {
      window.localStorage.removeItem(fullKey);
      return undefined;
    }
    memoryCache.set(fullKey, parsed);
    return parsed.value;
  } catch {
    return undefined;
  }
}

export function writeClientCache<T>(
  key: string,
  value: T,
  ttlMs = 120_000,
  namespace = "app",
): void {
  const fullKey = getPartitionedStorageKey(namespace, key);
  const envelope: CacheEnvelope<T> = {
    value,
    expiresAt: Date.now() + Math.max(1_000, ttlMs),
  };

  if (memoryCache.size >= MAX_MEMORY_ENTRIES && !memoryCache.has(fullKey)) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  memoryCache.set(fullKey, envelope);

  if (!hasLocalStorage()) return;
  try {
    window.localStorage.setItem(fullKey, JSON.stringify(envelope));
  } catch {
    // Ignore quota errors in private browsing / full storage
  }
}

export function invalidateClientCache(key?: string, namespace = "app"): void {
  if (key) {
    const fullKey = getPartitionedStorageKey(namespace, key);
    memoryCache.delete(fullKey);
    if (hasLocalStorage()) {
      try {
        window.localStorage.removeItem(fullKey);
      } catch {
        // Ignore storage errors
      }
    }
    return;
  }

  const prefix = `luxee:${namespace}:`;
  for (const k of Array.from(memoryCache.keys())) {
    if (k.startsWith(prefix)) memoryCache.delete(k);
  }
  if (hasLocalStorage()) {
    try {
      for (let i = window.localStorage.length - 1; i >= 0; i--) {
        const storageKey = window.localStorage.key(i);
        if (storageKey?.startsWith(prefix)) {
          window.localStorage.removeItem(storageKey);
        }
      }
    } catch {
      // Ignore storage errors
    }
  }
}

export async function coalesceRequest<T>(
  key: string,
  fetcher: () => Promise<T>,
  options: { ttlMs?: number; namespace?: string } = {},
): Promise<T> {
  const namespace = options.namespace ?? "req";
  if (options.ttlMs && options.ttlMs > 0) {
    const cached = readClientCache<T>(key, namespace);
    if (cached !== undefined) return cached;
  }

  const fullKey = `${namespace}:${key}`;
  const pending = inFlightRequests.get(fullKey) as Promise<T> | undefined;
  if (pending) return pending;

  const promise = fetcher()
    .then((result) => {
      if (options.ttlMs && options.ttlMs > 0) {
        writeClientCache(key, result, options.ttlMs, namespace);
      }
      return result;
    })
    .finally(() => {
      inFlightRequests.delete(fullKey);
    });

  inFlightRequests.set(fullKey, promise);
  return promise;
}
