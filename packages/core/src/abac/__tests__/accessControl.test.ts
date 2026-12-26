import { describe, expect, it, vi } from "vitest"
import * as abac from ".."
import * as domain from "../../domain"
import { createAccessControl, type AbacModuleCatalog, type AbacPolicy, type AccessControlOptions, type AccessSubject } from ".."

const catalog: AbacModuleCatalog = {
  moduleKey: "orders",
  actions: ["read", "update", "create", "delete"],
  capabilities: ["export"],
  fields: Object.fromEntries((["id", "status", "ownerId", "email", "note"] as const).map((key) => [key, { key, type: "string" as const, operators: ["equals" as const] }])),
}

const everyone = { logic: "AND" as const, conditions: [] }
const when = (field: string, value: string) => ({ logic: "AND" as const, conditions: [{ field, operator: "equals" as const, value }] })

function policy(policyId: string, source: Partial<AbacPolicy["source"]>, payload: Partial<AbacPolicy["payload"]>, rest: Partial<AbacPolicy> = {}): AbacPolicy {
  return {
    moduleKey: "orders", effect: "allow", priority: 1, ...rest,
    source: { policyId, scopeType: "tenant_default", ...source },
    payload: { actions: ["read"], capabilities: [], conditions: { version: 2, systemScope: everyone, userFilters: everyone }, ...payload },
  }
}
const own = { version: 2 as const, systemScope: when("ownerId", "user.id"), userFilters: everyone }

const policies: AbacPolicy[] = [
  policy("clerk-own", { scopeType: "role", scopeRefId: "clerk" }, { actions: ["read", "update"], conditions: own, fieldAccess: { read: { id: "allow", status: "allow", ownerId: "allow", email: "mask" }, write: ["status"] } }),
  policy("manager-all", { scopeType: "role", scopeRefId: "manager" }, { actions: ["read", "update", "create", "delete"], capabilities: ["export"] }),
  policy("clerk-not-closed", { scopeType: "role", scopeRefId: "clerk" }, { actions: ["update"], conditions: { version: 2, systemScope: when("status", "closed"), userFilters: everyone } }, { effect: "deny", priority: 5 }),
]
const options = (overrides: Partial<AccessControlOptions> = {}): AccessControlOptions => ({ catalog, policies, fields: { id: {}, status: {}, ownerId: {}, email: { format: "email" }, note: {} }, ...overrides })
const clerk: AccessSubject = { userId: "ada", roleId: "clerk", tenantId: "t1" }
const row = { id: "o1", status: "open", ownerId: "ada", email: "ada@shop.test", note: "late", secret: "x" }

describe("createAccessControl", () => {
  it("answers every question for one subject", async () => {
    const ada = await createAccessControl(options()).forSubject(clerk)
    expect(ada.can("read")).toBe(true)
    expect(ada.can("delete")).toBe(false)
    expect(ada.canRecord("read", row)).toBe(true)
    expect(ada.canRecord("read", { ...row, ownerId: "bob" })).toBe(false)
    expect(abac.evaluatePredicate(row, ada.scope("read"))).toBe(true)
    expect(abac.evaluatePredicate({ ...row, ownerId: "bob" }, ada.scope("read"))).toBe(false)
    expect(() => ada.scope("delete")).toThrow(domain.ForbiddenError)
    expect(ada.visible(row)).toEqual({ id: "o1", status: "open", ownerId: "ada", email: "a***@shop.test" })
    expect(() => ada.visible({ ...row, ownerId: "bob" })).toThrow(domain.ForbiddenError)
    expect(ada.explain({ action: "read", record: row })).toMatchObject({ allowed: true, fieldRead: { email: "mask", note: "omit" } })
    expect(ada.explain({ action: "delete" }).allowed).toBe(false)
    expect(ada.authorizer.canGlobalCapability("export")).toBe(false)
  })

  it("checks a write against the stored and the new row, and only the changed fields", async () => {
    const ada = await createAccessControl(options()).forSubject(clerk)
    const write = (existing: Record<string, unknown> | null, record: Record<string, unknown>, changedFields?: string[]) => () => ada.assertWrite({ action: "update", existing, record, ...(changedFields ? { changedFields } : {}) })
    expect(write(row, { ...row, status: "packed" }, ["status"])).not.toThrow()
    expect(write(row, { ...row, note: "n" }, ["note"])).toThrow(domain.ForbiddenError)
    expect(write(row, { ...row, status: "packed" })).toThrow(domain.ForbiddenError)
    // Moving a row out of the denied state, or into one's own hands, is judged by the stored row too.
    expect(write({ ...row, status: "closed" }, row, ["status"])).toThrow(domain.ForbiddenError)
    expect(write({ ...row, ownerId: "bob" }, row, ["status"])).toThrow(domain.ForbiddenError)
    const mia = await createAccessControl(options()).forSubject({ userId: "mia", roleId: "manager" })
    expect(() => mia.assertWrite({ action: "create", existing: null, record: row })).not.toThrow()
    expect(mia.visible(row)).toEqual({ id: "o1", status: "open", ownerId: "ada", email: "ada@shop.test", note: "late" })
  })

  it("refuses a missing row instead of answering for the whole collection", async () => {
    const mia = await createAccessControl(options()).forSubject({ userId: "mia", roleId: "manager" })
    for (const missing of [undefined, null, "o1", []]) {
      expect(() => mia.canRecord("read", missing as never)).toThrow(/canRecord was called without a record/)
      expect(() => mia.visible(missing as never)).toThrow(/visible was called without a record/)
      expect(() => mia.assertWrite({ action: "update", record: missing as never, existing: null })).toThrow(/assertWrite was called without a record/)
      if (missing !== null) expect(() => mia.assertWrite({ action: "update", record: row, existing: missing as never })).toThrow(/without an existing row/)
    }
  })

  it("agrees with the bundle factory and evaluator the framework uses", async () => {
    const applicable = policies.filter((entry) => entry.source.scopeRefId === "clerk")
    const context = { userId: "ada", roleId: "clerk", tenantId: "t1" }
    const direct = await domain.createAbacBundle({ provider: { resolve: async () => applicable }, mode: "tenant", moduleKey: "orders", context, catalog })
    const ada = await createAccessControl(options()).forSubject(clerk)
    expect(ada.bundle.securityDigest).toBe(direct.securityDigest)
    const framework = domain.createAbacAuthorizer(direct)
    for (const action of ["read", "update", "create", "delete", "unknown"]) {
      expect(ada.can(action)).toBe(framework.authorizeCollection(action).allowed)
      for (const status of ["open", "closed", null]) for (const ownerId of ["ada", "bob", null]) {
        const record = { ...row, status, ownerId }
        expect(ada.canRecord(action, record)).toBe(framework.canRecordAction(action, record))
      }
    }
  })

  it("applies branch, department and user policies only to their subject", async () => {
    const access = createAccessControl(options({ policies: [
      policy("b", { scopeType: "branch", scopeRefId: "b1" }, { actions: ["read"] }),
      policy("d", { scopeType: "department", scopeRefId: "d1" }, { actions: ["update"] }),
      policy("u", { scopeType: "user", scopeRefId: "ada" }, { actions: ["delete"] }),
    ] }))
    const actions = async (subject: AccessSubject) => { const one = await access.forSubject(subject); return ["read", "update", "delete"].filter((action) => one.can(action)) }
    expect(await actions({ userId: "ada", branchId: "b1", departmentId: "d1" })).toEqual(["read", "update", "delete"])
    expect(await actions({ userId: "bob", branchId: "b2", departmentId: null })).toEqual([])
    expect(await actions({ userId: "bob", branchId: "b1" })).toEqual(["read"])
  })

  it("supports platform operators, and refuses tenant scopes for them", async () => {
    const access = createAccessControl(options({ mode: "platform", policies: [policy("ops", { scopeType: "platform_default" }, {})] }))
    expect((await access.forSubject({ userId: "root" })).can("read")).toBe(true)
    expect(() => createAccessControl(options({ mode: "platform" , policies: [policy("t", {}, {})] }))).toThrow(/"t" can never apply: scope type "tenant_default" is not used in platform mode/)
  })
})

describe("createAccessControl startup checks", () => {
  it("refuses a policy that could never apply, instead of dropping a deny", async () => {
    const broken: Array<[Partial<AbacPolicy["source"]>, RegExp]> = [
      [{ scopeType: "role" }, /"broken" can never apply: scope type "role" needs a scopeRefId/],
      [{ scopeType: "user", scopeRefId: "" }, /scope type "user" needs a scopeRefId/],
      [{ scopeType: "tenant_default", scopeRefId: "t1" }, /applies to everyone and takes no scopeRefId/],
      [{ scopeType: "platform_default" }, /is not used in tenant mode/],
      [{ scopeType: "team" as never, scopeRefId: "x" }, /"team" is not used in tenant mode/],
    ]
    for (const [source, message] of broken) {
      const deny = policy("broken", source, {}, { effect: "deny", priority: 9 })
      expect(() => createAccessControl(options({ policies: [...policies, deny] }))).toThrow(message)
      await expect(createAccessControl(options({ policies: () => [...policies, deny] })).forSubject(clerk)).rejects.toThrow(domain.InvalidPolicyConfigurationError)
    }
  })

  it("refuses unknown settings, modes, formats, sizes and catalog names", () => {
    expect(() => createAccessControl({ ...options(), polices: [] } as never)).toThrow('createAccessControl has the unknown setting "polices". Fix: use only catalog, policies, mode, fields, maxEntries.')
    expect(() => createAccessControl(options({ mode: "Tenant" as never }))).toThrow('createAccessControl has the mode "Tenant". Fix: use "tenant" or "platform".')
    expect(() => createAccessControl(options({ fields: { id: { format: "mail" as never } } }))).toThrow('Field "id" has the unknown format "mail". Fix: use only text, email, phone, date, identifier, json.')
    expect(() => createAccessControl(options({ maxEntries: 0 }))).toThrow(domain.InvalidPolicyConfigurationError)
    expect(() => createAccessControl(options({ policies: [policy("typo", { scopeType: "role", scopeRefId: "nobody" }, { actions: ["reed"] })] }))).toThrow(domain.InvalidPolicyConfigurationError)
  })

  it("refuses a subject whose role would silently not count", async () => {
    const access = createAccessControl(options())
    await expect(access.forSubject({ userId: "ada", rolId: "clerk" } as never)).rejects.toThrow('The access subject has the unknown value "rolId". Fix: use only userId, roleId, branchId, departmentId, tenantId.')
    await expect(access.forSubject({ userId: "" })).rejects.toThrow("The access subject has no usable userId. Fix: pass a non-empty string.")
    await expect(access.forSubject({ roleId: "clerk" } as never)).rejects.toThrow(/no usable userId/)
    await expect(access.forSubject({ userId: "ada", roleId: "" })).rejects.toThrow("The access subject has no usable roleId. Fix: pass a non-empty string, or leave it out.")
    await expect(access.forSubject({ userId: "ada", roleId: ["clerk"] as never })).rejects.toThrow(domain.ConfigurationError)
  })

  it("keeps its own copy of a checked list, and asks a function every time", async () => {
    const list = [...structuredClone(policies)]
    const access = createAccessControl(options({ policies: list }))
    list[0]!.payload.conditions = { version: 2, systemScope: everyone, userFilters: everyone }
    list.push(policy("late", {}, { actions: ["delete"] }))
    const ada = await access.forSubject(clerk)
    expect(ada.can("delete")).toBe(false)
    expect(ada.canRecord("read", { ...row, ownerId: "bob" })).toBe(false)

    let current = policies
    const load = vi.fn(async () => current)
    const live = createAccessControl(options({ policies: load }))
    expect((await live.forSubject(clerk)).can("read")).toBe(true)
    current = []
    expect((await live.forSubject(clerk)).can("read")).toBe(false)
    expect(load).toHaveBeenCalledTimes(2)
    expect(load).toHaveBeenCalledWith(clerk)
    await expect(createAccessControl(options({ policies: async () => { throw new Error("down") } })).forSubject(clerk)).rejects.toThrow("down")
  })

  it("reuses a prepared set for the same subject and keeps at most maxEntries", async () => {
    const access = createAccessControl(options({ maxEntries: 1 }))
    const first = (await access.forSubject(clerk)).bundle
    expect((await access.forSubject({ ...clerk })).bundle).toBe(first)
    await access.forSubject({ userId: "bob" })
    expect((await access.forSubject(clerk)).bundle).not.toBe(first)
  })

  it("shows only catalog fields when none are listed", async () => {
    const access = createAccessControl({ catalog, policies })
    const mia = await access.forSubject({ userId: "mia", roleId: "manager" })
    expect(mia.visible(row)).toEqual({ id: "o1", status: "open", ownerId: "ada", email: "ada@shop.test", note: "late" })
  })
})

describe("@xonava/core/abac and @xonava/core/domain", () => {
  it("share one set of functions", () => {
    const own = ["createAccessControl"]
    for (const [name, value] of Object.entries(abac)) if (!own.includes(name)) expect((domain as Record<string, unknown>)[name], name).toBe(value)
    for (const name of Object.keys(domain).filter((key) => /abac/i.test(key))) expect(Object.keys(abac), name).toContain(name)
    expect(Object.keys(domain)).not.toContain("createAccessControl")
  })

  it("accept each other's verified bundle, and neither accepts a copy", async () => {
    const { bundle } = await createAccessControl(options()).forSubject(clerk)
    expect(() => domain.assertVerifiedAbacBundle(bundle)).not.toThrow()
    const other = await domain.createAbacBundle({ provider: { resolve: async () => [] }, mode: "tenant", moduleKey: "orders", context: {}, catalog })
    expect(() => abac.createAbacAuthorizer(other)).not.toThrow()
    for (const forged of [{ ...bundle }, structuredClone(bundle), JSON.parse(JSON.stringify(bundle))]) {
      expect(() => abac.createAbacAuthorizer(forged as never)).toThrow()
      expect(() => domain.createAbacAuthorizer(forged as never)).toThrow()
    }
  })
})
