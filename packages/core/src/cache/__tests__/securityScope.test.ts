import { describe, expect, it } from "vitest"
import { securityCachePartition, securityCacheScope, type SecurityCachePartitionInput } from "../securityScope"

const refused = { canCache: false, partition: "" }
const input = (over: Partial<SecurityCachePartitionInput> = {}): SecurityCachePartitionInput => ({ anonymous: false, securityDigest: "d", cacheScopeKey: "k", requestDependent: false, ...over })

describe("securityCachePartition", () => {
  it("caches for a digest and a scope key, and names both", () => {
    expect(securityCachePartition(input())).toEqual({ canCache: true, partition: "abac:d:k" })
    expect(securityCachePartition(input({ cacheScopeKey: " k " }))).toEqual({ canCache: true, partition: "abac:d: k " })
  })

  it("does not cache without a scope key", () => {
    for (const cacheScopeKey of [undefined, "", "  "]) expect(securityCachePartition(input({ cacheScopeKey }))).toEqual({ canCache: false, partition: "abac:d:default" })
  })

  it("does not cache without a digest, nor what depends on the request", () => {
    for (const securityDigest of [undefined, "", "  "]) expect(securityCachePartition(input({ securityDigest }))).toEqual(refused)
    expect(securityCachePartition(input({ requestDependent: true }))).toEqual(refused)
    expect(securityCachePartition(input({ requestDependent: true, anonymous: true, publicPartition: "p" }))).toEqual(refused)
  })

  it("keeps anonymous and signed-in callers apart", () => {
    expect(securityCachePartition(input({ anonymous: true, publicPartition: "p" }))).toEqual({ canCache: true, partition: "p" })
    expect(securityCachePartition(input({ anonymous: true }))).toEqual(refused)
    expect(securityCachePartition(input({ publicPartition: "p" }))).toEqual(refused)
  })
})

describe("securityCacheScope", () => {
  const scope = (over: Partial<Parameters<typeof securityCacheScope>[0]> = {}) => securityCacheScope({ partition: "p", scope: { kind: "tenant", tenantId: "t" }, scopeId: "s", cacheScopeKey: "k", ...over })

  it("gives another segment for another partition, tenant, scope or scope key", () => {
    const all = [
      scope(), scope({ partition: "q" }), scope({ scope: { kind: "tenant", tenantId: "u" } }), scope({ scope: { kind: "tenant" } }), scope({ cacheScopeKey: undefined }), scope({ cacheScopeKey: "" }),
      scope({ scope: { kind: "platform" } }), scope({ scope: { kind: "platform" }, scopeId: "t" }), scope({ partition: "p:t", scope: { kind: "tenant", tenantId: "" } }),
    ]
    expect(new Set(all).size).toBe(all.length)
  })

  it("keeps the format that stored answers were filed under", () => {
    expect(scope()).toContain("list-scope:v2")
    expect(scope({ scope: { kind: "platform" } })).toContain('"scope"')
    expect(scope()).toContain('"tenant"')
  })
})
