import { describe, expect, it, vi } from "vitest"
import { encodeExecutionScopeId } from "../../domain/executionScope"
import { TenantScopeViolationError } from "../../domain/errors"
import { EXECUTION_SCOPE_ID_PREFIX } from "../../spec/authority"
import { assertTenantCacheTag, assertTenantIdempotencyScope, createTenantScopedIdempotencyPort, encodeTenantCacheTag } from "../scoped"

const tenantScopeId = (tenantId: string): string => encodeExecutionScopeId({ kind: "tenant", tenantId })

describe("tenant idempotency scopes are rooted in the execution scope id", () => {
  it("is not exported under the removed tenant:<len>:<id> encoding", async () => {
    const exported: Record<string, unknown> = await import("../scoped")
    expect(exported.encodeTenantIdempotencyScope).toBeUndefined()
    expect(exported.decodeTenantIdempotencyScope).toBeUndefined()
  })

  it("accepts the tenant's scope id and any ':'-suffixed sub-scope of it", () => {
    for (const tenantId of ["t1", "a:b", "x:1:y", "tenant:1:x"]) {
      const root = tenantScopeId(tenantId)
      expect(() => assertTenantIdempotencyScope(root, tenantId)).not.toThrow()
      expect(() => assertTenantIdempotencyScope(`${root}:mod:create:principal:p`, tenantId)).not.toThrow()
      expect(() => assertTenantIdempotencyScope(`${root}:`, tenantId)).not.toThrow()
    }
  })

  it("refuses another tenant's scope id, platform and system scope ids, and the application scope id", () => {
    const own = tenantScopeId("t1")
    expect(() => assertTenantIdempotencyScope(`${tenantScopeId("t2")}:create`, "t1")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantIdempotencyScope(tenantScopeId("t2"), "t1")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantIdempotencyScope(`${encodeExecutionScopeId({ kind: "platform", platformKey: "t1" })}:create`, "t1")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantIdempotencyScope(`${encodeExecutionScopeId({ kind: "system", systemKey: "t1" })}:create`, "t1")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantIdempotencyScope(`${encodeExecutionScopeId({ kind: "application", applicationKey: "t1" })}:create`, "t1")).toThrow(TenantScopeViolationError)
    expect(own.startsWith(EXECUTION_SCOPE_ID_PREFIX)).toBe(true)
  })

  it("refuses a scope that lacks the ':' boundary after the tenant's scope id", () => {
    const own = tenantScopeId("t1")
    expect(() => assertTenantIdempotencyScope(`${own}x`, "t1")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantIdempotencyScope(`${own}-create`, "t1")).toThrow(TenantScopeViolationError)
    // The leading characters of a scope id are not a scope id: a truncated id is no tenant's scope.
    expect(() => assertTenantIdempotencyScope(own.slice(0, -1), "t1")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantIdempotencyScope("", "t1")).toThrow(TenantScopeViolationError)
  })

  it("refuses the removed legacy tenant: forms for the owning tenant", () => {
    expect(() => assertTenantIdempotencyScope("tenant:2:t1", "t1")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantIdempotencyScope("tenant:2:t1:mod:create", "t1")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantIdempotencyScope("tenant:t1", "t1")).toThrow(TenantScopeViolationError)
  })

  it("refuses a tenant that has no scope id (blank or oversized) with a violation, not an encoding error", () => {
    expect(() => assertTenantIdempotencyScope("fscope:v1:x", " ")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantIdempotencyScope("fscope:v1:x", "")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantIdempotencyScope("fscope:v1:x", "t".repeat(5000))).toThrow(TenantScopeViolationError)
    expect(() => assertTenantCacheTag("fscope:v1:x:tag", " ")).toThrow(TenantScopeViolationError)
  })

  it("rejects a non-string scope instead of coercing it", () => {
    expect(() => assertTenantIdempotencyScope(undefined as unknown as string, "t1")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantIdempotencyScope({ toString: () => tenantScopeId("t1") } as unknown as string, "t1")).toThrow(TenantScopeViolationError)
  })

  it("the tenant-scoped port forwards a scope rooted in the tenant's scope id and refuses the legacy form", async () => {
    const acquire = vi.fn(async () => ({ kind: "acquired" }))
    const base = { acquire, renew: vi.fn(), complete: vi.fn() }
    const port = createTenantScopedIdempotencyPort<unknown, any>(base, "t1")
    const request = { key: "k", fingerprint: "f", leaseDurationMs: 1000 }
    await port.acquire({ ...request, scope: `${tenantScopeId("t1")}:mod:create:principal:p` })
    expect(acquire).toHaveBeenCalledTimes(1)
    await expect(port.acquire({ ...request, scope: "tenant:2:t1:mod:create" })).rejects.toThrow(TenantScopeViolationError)
    await expect(port.acquire({ ...request, scope: `${tenantScopeId("t2")}:mod:create` })).rejects.toThrow(TenantScopeViolationError)
    expect(acquire).toHaveBeenCalledTimes(1)
  })
})

describe("tenant cache tags are rooted in the execution scope id", () => {
  it("has the form <scope id>:<tag>", () => {
    expect(encodeTenantCacheTag("t1", "people")).toBe(`${tenantScopeId("t1")}:people`)
    expect(encodeTenantCacheTag("a:b", "scope")).toBe(`${tenantScopeId("a:b")}:scope`)
    expect(encodeTenantCacheTag("t1", "people").startsWith("tenant:")).toBe(false)
  })

  it("is advanced only by its own tenant", () => {
    const tag = encodeTenantCacheTag("t1", "people")
    expect(() => assertTenantCacheTag(tag, "t1")).not.toThrow()
    expect(() => assertTenantCacheTag(tenantScopeId("t1"), "t1")).not.toThrow()
    expect(() => assertTenantCacheTag(tag, "t2")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantCacheTag(`${tenantScopeId("t1")}x:people`, "t1")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantCacheTag("people", "t1")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantCacheTag("tenant:2:t1:people", "t1")).toThrow(TenantScopeViolationError)
    expect(() => assertTenantCacheTag(undefined as unknown as string, "t1")).toThrow(TenantScopeViolationError)
  })
})
