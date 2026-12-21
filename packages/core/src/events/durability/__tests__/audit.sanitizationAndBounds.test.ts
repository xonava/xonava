import { describe, expect, it } from "vitest"
import { MAX_AUDIT_VALUE_DEPTH, MAX_AUDIT_VALUE_NODES_CEILING, MAX_AUDIT_VALUE_DEPTH_CEILING, buildAuditRecord, classifyAuditValue, defaultAuditSanitizer, resolveAuditValueLimits, sanitizeAuditValue } from "../audit"

describe("audit port coverage paths", () => {
  it("sanitizes sensitive keys, scalar values, arrays, and nested objects", () => {
    expect(defaultAuditSanitizer("email@example.com and 2026-08-05")).toBe("[redacted] and [redacted]")
    expect(defaultAuditSanitizer(["+1 234 567 8901", 42, null])).toEqual(["+[redacted]", 42, null])
    expect(defaultAuditSanitizer({ patientName: "Alice", safe: { note: "private", value: "ok" } })).toEqual({
      patientName: "[redacted]",
      safe: { note: "[redacted]", value: "ok" },
    })
    expect(defaultAuditSanitizer(false)).toBe(false)
  })

  it("builds defaults while preserving explicit nulls and metadata", () => {
    const occurredAt = new Date("2026-08-05T00:00:00Z")
    const actor = { id: "user-1", kind: "human" as const, authentication: { kind: "authenticated" as const, method: "test", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
    expect(buildAuditRecord({
      id: "audit-1",
      occurredAt,
      actor,
      action: "update",
      resourceType: "patient",
      resourceId: "patient-1",
      tenantId: null,
      oldValue: null,
      newValue: { status: "active" },
      metadata: { source: "test" },
    })).toEqual(expect.objectContaining({ id: "audit-1", oldValue: null, newValue: { status: "active" }, metadata: { source: "test" } }))
    expect(buildAuditRecord({ id: "audit-2", occurredAt, actor, action: "read", resourceType: "x", resourceId: "y", tenantId: "tenant-1" })).toEqual(expect.objectContaining({ oldValue: null, newValue: null }))
  })

  it("omits classified free-text fields before heuristic sanitization", () => {
    const classified = classifyAuditValue({ note: "email@example.com", status: "ok", nested: { secret: "keep out" } }, {
      note: "omit",
      nested: "include",
    })
    expect(defaultAuditSanitizer(classified)).toEqual({ status: "ok", nested: { secret: "[redacted]" } })
  })

  it("does not create a prototype through JSON __proto__ keys", () => {
    const value = defaultAuditSanitizer(JSON.parse('{"__proto__":{"polluted":true},"safe":1}')) as Record<string, unknown>
    expect(Object.hasOwn(value, "__proto__")).toBe(true)
    expect((value as { polluted?: boolean }).polluted).toBeUndefined()
  })

  it("bounds deep and cyclic audit values without throwing or invoking accessors", () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(defaultAuditSanitizer(cyclic)).toEqual({ self: "[circular]" })
    let deep: unknown = { value: "ok" }
    for (let index = 0; index < MAX_AUDIT_VALUE_DEPTH + 2; index += 1) deep = { child: deep }
    expect(JSON.stringify(defaultAuditSanitizer(deep))).toContain("[truncated]")
    let reads = 0
    const accessor: Record<string, unknown> = {}
    Object.defineProperty(accessor, "secret", { enumerable: true, get() { reads += 1; return "value" } })
    expect(defaultAuditSanitizer(accessor)).toEqual({ secret: "[redacted]" })
    expect(reads).toBe(0)
  })
})

describe("audit valueLimits", () => {
  const wide = { items: Array.from({ length: 20 }, (_, index) => index) }
  it("defaults to today's limits, frozen", () => {
    expect(resolveAuditValueLimits(undefined, "Op")).toEqual({ maxNodes: 10_000, maxDepth: 64 })
    expect(resolveAuditValueLimits({}, "Op")).toEqual({ maxNodes: 10_000, maxDepth: 64 })
    expect(Object.isFrozen(resolveAuditValueLimits({ maxNodes: 5 }, "Op"))).toBe(true)
  })
  it("refuses a bad value at definition time with a Fix", () => {
    for (const bad of [{ maxNodes: 0 }, { maxNodes: MAX_AUDIT_VALUE_NODES_CEILING + 1 }, { maxDepth: 1.5 }, { maxDepth: MAX_AUDIT_VALUE_DEPTH_CEILING + 1 }, { maxDepth: Number.NaN }]) {
      expect(() => resolveAuditValueLimits(bad, "Operation x")).toThrow(/Operation x audit value limit max(Nodes|Depth) must be a whole number from 1 to \d+\. Fix: set valueLimits\./)
    }
    expect(() => resolveAuditValueLimits({ maxNode: 5 } as never, "Op")).toThrow(/unknown audit value limit "maxNode".*Fix:/)
    expect(() => resolveAuditValueLimits([] as never, "Op")).toThrow(/not an object.*Fix:/)
    expect(() => resolveAuditValueLimits(null as never, "Op")).toThrow(/not an object.*Fix:/)
    expect(resolveAuditValueLimits({ maxNodes: MAX_AUDIT_VALUE_NODES_CEILING, maxDepth: MAX_AUDIT_VALUE_DEPTH_CEILING }, "Op")).toEqual({ maxNodes: 100_000, maxDepth: 256 })
  })
  it("truncates at the configured node count and depth, in both the classify and sanitize passes", () => {
    const limits = resolveAuditValueLimits({ maxNodes: 5 }, "Op")
    expect(defaultAuditSanitizer(wide, limits)).toEqual({ items: [0, 1, 2, "[truncated]"] })
    expect(defaultAuditSanitizer(wide)).toEqual(wide)
    const deep = { a: { b: { c: 1 } } }
    expect(defaultAuditSanitizer(deep, resolveAuditValueLimits({ maxDepth: 1 }, "Op"))).toEqual({ a: { b: "[truncated]" } })
    expect(classifyAuditValue(deep, { a: "include" }, resolveAuditValueLimits({ maxDepth: 1 }, "Op"))).toEqual({ a: { b: "[truncated]" } })
  })
  it("sanitizeAuditValue applies the limits to the default sanitizer and leaves an app sanitizer in charge", () => {
    const limits = resolveAuditValueLimits({ maxNodes: 2 }, "Op")
    const viaDefault = sanitizeAuditValue(wide, { limits })
    expect(viaDefault).toEqual({ items: ["[truncated]"] })
    expect(sanitizeAuditValue(wide, { sanitizer: defaultAuditSanitizer, limits })).toEqual(viaDefault)
    const own = (value: unknown) => ({ seen: value })
    expect(sanitizeAuditValue(wide, { sanitizer: own, limits })).toEqual({ seen: wide })
    expect(sanitizeAuditValue({ secret: "x", keep: 1 }, { sanitizer: own, classifications: { secret: "omit" } })).toEqual({ seen: { keep: 1 } })
  })
})
