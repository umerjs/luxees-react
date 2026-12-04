/**
 * Client-side deterministic consistent hashing & storage/request shard routing.
 */

export function fnv1aHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function getClientShardIndex(key: string, shardCount = 8): number {
  if (!Number.isInteger(shardCount) || shardCount <= 1) return 0;
  return fnv1aHash(key) % shardCount;
}

export function getShardRequestHeaders(
  shardKey: string,
  shardCount = 8,
): Record<string, string> {
  return {
    "X-Shard-Key": shardKey,
    "X-Shard-Id": String(getClientShardIndex(shardKey, shardCount)),
  };
}

export function getPartitionedStorageKey(
  namespace: string,
  key: string,
  partitions = 4,
): string {
  const shard = getClientShardIndex(key, partitions);
  return `luxee:${namespace}:p${shard}:${key}`;
}
