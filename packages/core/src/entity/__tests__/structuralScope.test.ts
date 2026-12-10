import { describe, expect, it } from "vitest"
import { ForbiddenError } from "../../domain/errors"
import { Predicate } from "../../domain/predicate"
import { structuralScopeFor } from "../entityScope"

const tenant = { kind: "tenant", tenantId: "t1" } as const
const application = { kind: "application", applicationKey: "app" } as const
const platform = { kind: "platform", platformKey: "p" } as const
const live = Predicate.isNull("deletedAt")

describe("structuralScopeFor", () => {
  it("scopes a tenant entity to the tenant, by the entity scope's field or the entity's tenant field", () => {
    expect(structuralScopeFor({ tenantField: "tenantId" }, tenant, { kind: "tenant" })).toEqual(Predicate.eq("tenantId", "t1"))
    expect(structuralScopeFor({ tenantField: "tenantId" }, tenant, { kind: "tenant", field: "org" })).toEqual(Predicate.eq("org", "t1"))
    expect(structuralScopeFor({}, tenant, { kind: "tenant" })).toBeUndefined()
  })

  it("scopes an application entity to the application key", () => {
    expect(structuralScopeFor({}, application, { kind: "application", field: "appKey" })).toEqual(Predicate.eq("appKey", "app"))
  })

  it("applies a platform or system scope filter and the active-row filter, conjoined", () => {
    const filter = Predicate.eq("region", "eu")
    expect(structuralScopeFor({}, platform, { kind: "platform", acknowledged: true, scopeFilter: filter })).toBe(filter)
    expect(structuralScopeFor({}, platform, { kind: "system", acknowledged: true, scopeFilter: filter })).toBe(filter)
    expect(structuralScopeFor({}, platform, { kind: "platform", acknowledged: true })).toBeUndefined()
    expect(structuralScopeFor({ activeRowFilter: live }, platform, { kind: "platform", acknowledged: true })).toBe(live)
    expect(structuralScopeFor({ tenantField: "tenantId", activeRowFilter: live }, tenant, { kind: "tenant" })).toEqual(Predicate.and(Predicate.eq("tenantId", "t1"), live))
    expect(structuralScopeFor({ activeRowFilter: live }, platform, { kind: "platform", acknowledged: true, scopeFilter: filter })).toEqual(Predicate.and(filter, live))
  })

  it("refuses an application entity outside an application scope and a tenant entity outside a tenant scope", () => {
    expect(() => structuralScopeFor({}, tenant, { kind: "application", field: "appKey" })).toThrow(ForbiddenError)
    expect(() => structuralScopeFor({ tenantField: "tenantId" }, platform, { kind: "tenant" })).toThrow(ForbiddenError)
    expect(() => structuralScopeFor({ tenantField: "tenantId" }, application, { kind: "tenant" })).toThrow(ForbiddenError)
  })

  it("applies only the active-row filter when no entity scope is given", () => {
    expect(structuralScopeFor({ activeRowFilter: live }, tenant, undefined)).toBe(live)
    expect(structuralScopeFor({}, tenant, undefined)).toBeUndefined()
  })
})
