/**
 * Centralized API client with retry logic, client-side rate limiting, caching, and shard routing.
 */

import { logger } from "@/shared/lib/logger";
import { coalesceRequest } from "@/shared/lib/cache";
import { getShardRequestHeaders } from "@/shared/lib/sharding";
import {
  checkClientRateLimit,
  CLIENT_RATE_LIMITS,
  parseRetryAfterMs,
  setEndpointCooldown,
  type ClientRateLimitConfig,
} from "./rateLimiter";

interface RetryConfig {
  maxRetries: number;
  baseDelay: number;
  maxDelay: number;
}

interface ApiResponse<T> {
  data: T | null;
  error: ApiError | null;
  success: boolean;
}

interface ApiError {
  message: string;
  code?: string;
  status?: number;
  details?: unknown;
}

const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  baseDelay: 1000,
  maxDelay: 10000,
};

function calculateBackoffDelay(attempt: number, config: RetryConfig): number {
  const exponentialDelay = config.baseDelay * Math.pow(2, attempt);
  const jitter = Math.random() * 1000;
  return Math.min(exponentialDelay + jitter, config.maxDelay);
}

function isRetryableError(error: unknown): boolean {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (status === 429) return false;
  }
  if (error instanceof Error) {
    const message = error.message.toLowerCase();
    return (
      message.includes("network") ||
      message.includes("timeout") ||
      message.includes("fetch") ||
      message.includes("connection")
    );
  }
  return false;
}

function parseError(error: unknown): ApiError {
  if (error instanceof Error) {
    return {
      message: error.message,
      details: error,
    };
  }

  if (typeof error === "object" && error !== null) {
    const err = error as Record<string, unknown>;
    return {
      message: String(err.message || "An error occurred"),
      code: String(err.code || "UNKNOWN"),
      status: typeof err.status === "number" ? err.status : undefined,
      details: error,
    };
  }

  return {
    message: String(error),
    code: "UNKNOWN",
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  config: Partial<RetryConfig> = {},
): Promise<ApiResponse<T>> {
  const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...config };
  let lastError: ApiError | null = null;

  for (let attempt = 0; attempt <= retryConfig.maxRetries; attempt++) {
    try {
      const data = await fn();
      return { data, error: null, success: true };
    } catch (error) {
      lastError = parseError(error);

      if (attempt < retryConfig.maxRetries && isRetryableError(error)) {
        const delay = calculateBackoffDelay(attempt, retryConfig);
        logger.warn(
          `Retrying request (attempt ${attempt + 1}/${retryConfig.maxRetries})`,
          { delay, error: lastError.message },
        );
        await sleep(delay);
      } else {
        break;
      }
    }
  }

  logger.error("Request failed after retries", lastError);
  return { data: null, error: lastError, success: false };
}

export async function executeSupabaseQuery<T>(
  queryFn: () => Promise<{ data: T | null; error: unknown }>,
): Promise<ApiResponse<T>> {
  try {
    const { data, error } = await queryFn();

    if (error) {
      const apiError = parseError(error);
      logger.error("Supabase query failed", apiError);
      return { data: null, error: apiError, success: false };
    }

    return { data, error: null, success: true };
  } catch (error) {
    const apiError = parseError(error);
    logger.error("Supabase query exception", apiError);
    return { data: null, error: apiError, success: false };
  }
}

export async function fetchApiJson<T>(
  url: string,
  options: {
    endpoint?: string;
    rateLimit?: ClientRateLimitConfig;
    cacheTtlMs?: number;
    shardKey?: string;
    init?: RequestInit;
  } = {},
): Promise<ApiResponse<T>> {
  const endpoint = options.endpoint ?? url;
  const rate = checkClientRateLimit(
    endpoint,
    options.rateLimit ?? CLIENT_RATE_LIMITS.READ,
  );
  if (!rate.allowed) {
    return {
      data: null,
      error: {
        message: "Rate limit exceeded locally. Please slow down.",
        code: "RATE_LIMITED",
        status: 429,
      },
      success: false,
    };
  }

  const runFetch = async () => {
    const shardHeaders = options.shardKey
      ? getShardRequestHeaders(options.shardKey)
      : {};
    const res = await fetch(url, {
      ...options.init,
      headers: {
        ...shardHeaders,
        ...(options.init?.headers ?? {}),
      },
    });

    if (res.status === 429) {
      const retryMs = parseRetryAfterMs(res.headers.get("Retry-After")) || 15_000;
      setEndpointCooldown(endpoint, retryMs);
      throw {
        message: "Too many requests. Please try again shortly.",
        code: "RATE_LIMITED",
        status: 429,
      };
    }

    if (!res.ok) {
      throw {
        message: `Request failed with status ${res.status}`,
        code: "HTTP_ERROR",
        status: res.status,
      };
    }

    return (await res.json()) as T;
  };

  return withRetry(() =>
    options.cacheTtlMs && (!options.init?.method || options.init.method === "GET")
      ? coalesceRequest(url, runFetch, {
          ttlMs: options.cacheTtlMs,
          namespace: "api",
        })
      : runFetch(),
  );
}

export function isSuccess<T>(
  response: ApiResponse<T>,
): response is ApiResponse<T> & { data: T; success: true } {
  return response.success && response.data !== null;
}
