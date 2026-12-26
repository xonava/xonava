import { serializeCacheKeyPart } from "./cache"

export interface SecurityCachePartitionInput {
  readonly anonymous: boolean
  /** The digest of the verified permission bundle the answer was decided with. */
  readonly securityDigest?: string | undefined
  readonly cacheScopeKey?: string | undefined
  /** The answer went through application code that saw the request, so it belongs to that request only. */
  readonly requestDependent: boolean
  /** The partition of a public read (policies and projection); present exactly when the route is public. */
  readonly publicPartition?: string | undefined
}

/**
 * Whether an answer may be cached, and which callers may share it. An answer is shared only between callers with the same
 * permission bundle and the same `cacheScopeKey`; without either it is not cached. An anonymous answer is shared only under a
 * public read's own partition, and an authenticated caller never shares one with it.
 */
export function securityCachePartition(input: SecurityCachePartitionInput): { readonly canCache: boolean; readonly partition: string } {
  const refused = { canCache: false, partition: "" }
  if (input.requestDependent || input.anonymous !== (input.publicPartition !== undefined)) return refused
  if (input.publicPartition !== undefined) return { canCache: true, partition: input.publicPartition }
  const { securityDigest: digest, cacheScopeKey } = input
  if (!digest || digest.trim().length === 0) return refused
  const hasScopeKey = Boolean(cacheScopeKey && cacheScopeKey.trim().length > 0)
  return { canCache: hasScopeKey, partition: `abac:${digest}:${hasScopeKey ? cacheScopeKey : "default"}` }
}

/**
 * The scope segment of a cached answer's key: security partition, execution scope and read-scope key. It is a canonical cache key
 * part (a JSON array), so it stays injective when tenant ids, partitions or scope keys contain ":". An absent scope key (null) is
 * distinct from every string.
 */
export function securityCacheScope(args: {
  readonly partition: string
  readonly scope: { readonly kind: string; readonly tenantId?: string }
  readonly scopeId: string
  readonly cacheScopeKey?: string | undefined
}): string {
  const owner = args.scope.kind === "tenant" ? ["tenant", args.scope.tenantId ?? null] : ["scope", args.scopeId]
  return serializeCacheKeyPart(["list-scope:v2", args.partition, ...owner, args.cacheScopeKey ?? null])
}
