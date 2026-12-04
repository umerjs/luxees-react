/**
 * Deterministic consistent-hashing and shard key helpers for serverless API routes.
 */

export function fnv1aHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function getShardIndex(key: string, shardCount: number): number {
  if (!Number.isInteger(shardCount) || shardCount <= 1) return 0;

  let b = -1n;
  let j = 0n;
  let k = BigInt(fnv1aHash(key)) | (BigInt(fnv1aHash(`v2:${key}`)) << 32n);

  while (j < BigInt(shardCount)) {
    b = j;
    k = (k * 2862933555777941757n + 1n) & 0xffffffffffffffffn;
    const denom = Number((k >> 33n) + 1n);
    j = BigInt(Math.floor((Number(b + 1n) * 2147483648) / denom));
  }

  return Number(b);
}

export function parseCsvList(value?: string | null): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function buildShardKey(
  namespace: string,
  shardIndex: number,
  key: string,
): string {
  return `shard:${shardIndex}:${namespace}:${key}`;
}
