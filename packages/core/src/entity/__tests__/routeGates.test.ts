import { describe, expect, it } from "vitest"
import { z } from "zod"
import { ConfigurationError } from "../../domain/errors"
import { assertRouteFlagSetting, assertRouteQuotaSetting, defineEntity, entityGateFor } from "../index"

const flag = (setting: unknown) => () => { assertRouteFlagSetting("Read \"r\"", setting) }
const quota = (setting: unknown) => () => { assertRouteQuotaSetting("Read \"r\"", setting) }
const entity = (extra: Record<string, unknown>) => () => defineEntity({
  moduleKey: "sales", entity: { name: "order", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, version: { type: "number" } } },
  entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, audit: false, cache: false,
  validation: { createBody: z.object({}), updateBody: z.object({}), idParams: z.object({ id: z.string() }) },
  ...extra,
} as never)

describe("the flag setting", () => {
  it.each([{ key: "a" }, { key: "k".repeat(128) }, { key: "a", offStatus: 404 }, { key: "a", offStatus: 403, failureMode: "fail-open" }, { key: "a", failureMode: "fail-closed" }])("takes %o", (setting) => {
    expect(flag(setting)).not.toThrow()
  })
  it.each([
    [undefined, "must be an object"], [null, "must be an object"], ["a", "must be an object"], [["a"], "must be an object"],
    [{}, "flag.key must be"], [{ key: " " }, "flag.key must be"], [{ key: 1 }, "flag.key must be"], [{ key: "k".repeat(5_000) }, "flag.key must be"],
    [{ key: "a", status: 404 }, 'unknown setting "status"'], [{ key: "a", offStatus: 200 }, "flag.offStatus is not recognised. Fix: use 404 or 403."],
    [{ key: "a", failureMode: "open" }, "flag.failureMode is not recognised. Fix: use fail-closed or fail-open."],
  ])("refuses %o", (setting, message) => {
    expect(flag(setting)).toThrow(ConfigurationError)
    expect(flag(setting)).toThrow(message)
    expect(flag(setting)).toThrow('Read "r": flag')
  })
})

describe("the quota setting", () => {
  it.each([{ name: "a" }, { name: "a", amount: 1 }, { name: "a", amount: Number.MAX_SAFE_INTEGER, per: "scope" }, { name: "a", per: "principal" }])("takes %o", (setting) => {
    expect(quota(setting)).not.toThrow()
  })
  it.each([
    ["a", "must be an object"], [{}, "quota.name must be"], [{ name: "" }, "quota.name must be"], [{ name: "\ud800" }, "quota.name must be"],
    [{ name: "a", amount: 0 }, "quota.amount must be"], [{ name: "a", amount: 1.5 }, "quota.amount must be"], [{ name: "a", amount: "2" }, "quota.amount must be"], [{ name: "a", amount: null }, "quota.amount must be"],
    [{ name: "a", per: "tenant" }, "quota.per is not recognised. Fix: use scope or principal."], [{ name: "a", limit: 3 }, 'unknown setting "limit"'],
  ])("refuses %o", (setting, message) => {
    expect(quota(setting)).toThrow(ConfigurationError)
    expect(quota(setting)).toThrow(message)
    expect(quota(setting)).toThrow('Read "r": quota')
  })
})

describe("flag and quota on an entity", () => {
  it("applies one setting to every route, or one to each named route", () => {
    const whole = entity({ flag: { key: "orders" }, quota: { name: "calls", amount: 2 } })()
    expect(entityGateFor(whole.flag, "list")).toEqual({ key: "orders" })
    expect(entityGateFor(whole.quota, "delete")).toEqual({ name: "calls", amount: 2 })
    const each = entity({ flag: { create: { key: "new" } }, quota: { list: { name: "reads" }, update: undefined } })()
    expect(entityGateFor(each.flag, "create")).toEqual({ key: "new" })
    expect(entityGateFor(each.flag, "list")).toBeUndefined()
    expect(entityGateFor(each.quota, "list")).toEqual({ name: "reads" })
    expect(entityGateFor(each.quota, "update")).toBeUndefined()
    expect(entityGateFor(undefined, "list")).toBeUndefined()
  })

  it("keeps its own frozen copy", () => {
    const setting = { key: "orders" }
    const compiled = entity({ flag: setting })()
    setting.key = "changed"
    expect(compiled.flag).toEqual({ key: "orders" })
    expect(Object.isFrozen(compiled.flag)).toBe(true)
  })

  it.each([
    [{ flag: {} }, 'Entity "order": flag.key must be'],
    [{ flag: { list: { key: "" } } }, 'Entity "order" route list: flag.key must be'],
    [{ flag: { list: { key: "a" }, key: "b" } }, 'unknown setting "list"'],
    [{ flag: { list: { key: "a" }, search: { key: "b" } } }, 'unknown setting "search"'],
    [{ flag: null }, "must be an object"],
    [{ quota: { create: { name: "a", amount: -1 } } }, 'Entity "order" route create: quota.amount must be'],
    [{ quota: { name: "a", create: { name: "b" } } }, 'unknown setting "create"'],
  ])("refuses %o", (extra, message) => {
    expect(entity(extra)).toThrow(ConfigurationError)
    expect(entity(extra)).toThrow(message)
  })
})
