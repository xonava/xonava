import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { MAX_BOUNDED_STALE_LAG_MS } from "../../query/readConsistency"
import { defineEntity } from "../defineEntity"
import { assertEntityReadConsistency, DEFAULT_READ_CONSISTENCY_ROUTE, resolveReadConsistencyRoute } from "../readConsistencyPolicy"

const bad = (config: unknown, pattern: RegExp | string) => expect(() => assertEntityReadConsistency("Widget", config), JSON.stringify(config)).toThrow(pattern)

describe("readConsistency declaration", () => {
  it("accepts a well-formed policy, and none", () => {
    expect(() => assertEntityReadConsistency("Widget", undefined)).not.toThrow()
    expect(() => assertEntityReadConsistency("Widget", {})).not.toThrow()
    expect(() => assertEntityReadConsistency("Widget", { list: { allow: [] } })).not.toThrow()
    expect(() => assertEntityReadConsistency("Widget", { list: { allow: ["strong", "eventual"] }, detail: { allow: ["bounded-stale"], minLagMs: 0, fallbackToPrimary: true } })).not.toThrow()
    expect(() => assertEntityReadConsistency("Widget", { detail: { allow: ["bounded-stale"], minLagMs: MAX_BOUNDED_STALE_LAG_MS } })).not.toThrow()
  })

  it("refuses what an HTTP caller can never ask for or what is not a class", () => {
    bad({ list: { allow: ["transaction"] } }, 'Entity "Widget" readConsistency.list.allow lists "transaction", which an HTTP caller may not request. Fix: list only strong, session, eventual, bounded-stale.')
    bad({ list: { allow: ["STRONG"] } }, 'Entity "Widget" readConsistency.list.allow lists "STRONG", which an HTTP caller may not request. Fix: list only strong, session, eventual, bounded-stale.')
    bad({ list: { allow: [{ class: "bounded-stale", maxLagMs: 1 }] } }, 'Entity "Widget" readConsistency.list.allow lists "[object Object]", which an HTTP caller may not request. Fix: list only strong, session, eventual, bounded-stale.')
    bad({ list: { allow: ["strong", "strong"] } }, /twice/)
    bad({ list: { allow: "strong" } }, /must be an array/)
    bad({ list: {} }, /must be an array/)
  })

  it("requires a floor with bounded-stale, in range, and refuses a floor or fallback without it", () => {
    bad({ list: { allow: ["bounded-stale"] } }, /minLagMs must be a non-negative safe integer/)
    bad({ list: { allow: ["bounded-stale"], minLagMs: -1 } }, /minLagMs/)
    bad({ list: { allow: ["bounded-stale"], minLagMs: 1.5 } }, /minLagMs/)
    bad({ list: { allow: ["bounded-stale"], minLagMs: MAX_BOUNDED_STALE_LAG_MS + 1 } }, /minLagMs/)
    bad({ list: { allow: ["bounded-stale"], minLagMs: "1000" } }, /minLagMs/)
    bad({ list: { allow: ["bounded-stale"], minLagMs: Number.NaN } }, /minLagMs/)
    bad({ list: { allow: ["strong"], minLagMs: 1000 } }, 'Entity "Widget" readConsistency.list sets minLagMs or fallbackToPrimary but does not allow bounded-stale, so they would never apply. Fix: add "bounded-stale" to allow, or remove them.')
    bad({ list: { allow: ["strong"], fallbackToPrimary: true } }, 'Entity "Widget" readConsistency.list sets minLagMs or fallbackToPrimary but does not allow bounded-stale, so they would never apply. Fix: add "bounded-stale" to allow, or remove them.')
    bad({ list: { allow: ["bounded-stale"], minLagMs: 1, fallbackToPrimary: "yes" } }, /fallbackToPrimary must be a boolean/)
  })

  it("refuses an unknown key, an unknown route and a malformed container", () => {
    bad({ list: { allow: ["strong"], maxLagMs: 1 } }, /unknown key "maxLagMs"/)
    bad({ create: { allow: ["strong"] } }, /unknown route "create"/)
    bad({ __proto__: null, update: { allow: [] } }, /unknown route/)
    bad([], 'Entity "Widget" has a readConsistency that is not an object. Fix: declare readConsistency as { list?: policy, detail?: policy }.')
    bad("strong", 'Entity "Widget" has a readConsistency that is not an object. Fix: declare readConsistency as { list?: policy, detail?: policy }.')
    bad(null, 'Entity "Widget" has a readConsistency that is not an object. Fix: declare readConsistency as { list?: policy, detail?: policy }.')
    bad({ list: [] }, /must be an object/)
    bad({ list: "strong" }, /must be an object/)
  })
})

describe("resolveReadConsistencyRoute", () => {
  it("defaults to the three classes the routes always accepted, with no fallback", () => {
    expect(resolveReadConsistencyRoute(undefined, "list")).toBe(DEFAULT_READ_CONSISTENCY_ROUTE)
    expect(resolveReadConsistencyRoute({ list: { allow: ["strong"] } }, "detail")).toBe(DEFAULT_READ_CONSISTENCY_ROUTE)
    expect(DEFAULT_READ_CONSISTENCY_ROUTE.allow).toEqual(["strong", "session", "eventual"])
    expect(DEFAULT_READ_CONSISTENCY_ROUTE.fallbackToPrimary).toBe(false)
    expect(Object.isFrozen(DEFAULT_READ_CONSISTENCY_ROUTE.allow)).toBe(true)
  })
  it("applies a declared route, with fallback off unless it says true", () => {
    expect(resolveReadConsistencyRoute({ list: { allow: ["bounded-stale"], minLagMs: 50 } }, "list")).toEqual({ allow: ["bounded-stale"], minLagMs: 50, fallbackToPrimary: false })
    expect(resolveReadConsistencyRoute({ detail: { allow: ["bounded-stale"], minLagMs: 50, fallbackToPrimary: true } }, "detail")).toEqual({ allow: ["bounded-stale"], minLagMs: 50, fallbackToPrimary: true })
    expect(resolveReadConsistencyRoute({ list: { allow: ["strong"] } }, "list")).toEqual({ allow: ["strong"], fallbackToPrimary: false })
  })
  it("does not share the declared array: a later change to the input cannot widen the route", () => {
    const allow: ("strong" | "eventual")[] = ["strong"]
    const resolved = resolveReadConsistencyRoute({ list: { allow } }, "list")
    allow.push("eventual")
    expect(resolved.allow).toEqual(["strong"])
    expect(Object.isFrozen(resolved)).toBe(true)
  })
})

describe("defineEntity readConsistency", () => {
  const input = (extra: Record<string, unknown>) => ({
    moduleKey: "t.widgets",
    entity: { name: "widget", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } } },
    entityScope: { kind: "tenant" },
    audit: false,
    cache: false,
    policy: { skipCapabilityCheck: true },
    validation: { createBody: { parse: (v: unknown) => v }, updateBody: { parse: (v: unknown) => v } },
    routes: { update: false, delete: false },
    ...extra,
  }) as never

  it("carries a frozen copy into the compiled definition and ignores later mutation of the input", () => {
    const config = { list: { allow: ["bounded-stale"] as ("bounded-stale")[], minLagMs: 500 } }
    const definition = defineEntity(input({ readConsistency: config })) as unknown as { readConsistency: typeof config }
    config.list.allow.push("bounded-stale")
    config.list.minLagMs = 0
    expect(definition.readConsistency).toEqual({ list: { allow: ["bounded-stale"], minLagMs: 500 } })
    expect(Object.isFrozen(definition.readConsistency)).toBe(true)
    expect(Object.isFrozen(definition.readConsistency.list)).toBe(true)
  })
  it("is optional: an entity without it defines unchanged", () => {
    expect((defineEntity(input({})) as unknown as { readConsistency?: unknown }).readConsistency).toBeUndefined()
  })
  it("refuses a malformed policy and a policy for a disabled route", () => {
    expect(() => defineEntity(input({ readConsistency: { list: { allow: ["bounded-stale"] } } }))).toThrow(ConfigurationError)
    expect(() => defineEntity(input({ routes: { update: false, delete: false, detail: false }, readConsistency: { detail: { allow: ["strong"] } } }))).toThrow('Entity "widget" declares readConsistency for the detail route, which is disabled, so the setting would never apply. Fix: enable the detail route or remove its readConsistency.')
    expect(() => defineEntity(input({ routes: { update: false, delete: false, list: false }, readConsistency: { list: { allow: [] } } }))).toThrow('Entity "widget" declares readConsistency for the list route, which is disabled, so the setting would never apply. Fix: enable the list route or remove its readConsistency.')
  })
})
