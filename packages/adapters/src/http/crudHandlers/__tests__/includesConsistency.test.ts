import { describe, expect, it, vi } from "vitest"
import { ValidationError } from "@xonava/core/domain"
import { defineEntity, parseIncludeParameter, resolveIncludePlan, type EntityReadConsistencyConfig } from "@xonava/core/entity"
import type { EntityDescriptor } from "@xonava/core/persistence"
import { prepareRequestedIncludes, type CrudIncludeConfig } from "../includes"

const descriptor = (name: string, extra: Record<string, unknown> = {}): EntityDescriptor<never> => ({
  name, primaryKey: "id", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, parentId: { type: "string" }, ...extra },
}) as never
const common = { policy: { skipCapabilityCheck: true }, cache: false, audit: false, entityScope: { kind: "tenant" }, routes: { create: false, update: false, delete: false }, listDefaults: { sortColumn: "id" }, sortableColumns: ["id"] } as const

/** root -> children (to-many) -> owner (to-one), each target with its own read policy. */
function build(childPolicy?: EntityReadConsistencyConfig, ownerPolicy?: EntityReadConsistencyConfig) {
  const owner: ReturnType<typeof defineEntity> = defineEntity({ ...common, moduleKey: "ic.owner", entity: descriptor("ic_owner"), ...(ownerPolicy ? { readConsistency: ownerPolicy } : {}) } as never)
  const child: ReturnType<typeof defineEntity> = defineEntity({
    ...common, moduleKey: "ic.child", entity: descriptor("ic_child"),
    relations: { owner: { kind: "many-to-one", target: () => owner, localKey: "parentId", targetKey: "id" } },
    ...(childPolicy ? { readConsistency: childPolicy } : {}),
  } as never)
  const root: ReturnType<typeof defineEntity> = defineEntity({
    ...common, moduleKey: "ic.root", entity: descriptor("ic_root"),
    relations: { children: { kind: "one-to-many", target: () => child, localKey: "id", targetKey: "parentId" } },
    includes: { list: ["children", "children.owner"], detail: ["children", "children.owner"] },
  } as never)
  return { root, child, owner }
}

async function run(path: string, declaration: unknown, childPolicy?: EntityReadConsistencyConfig, ownerPolicy?: EntityReadConsistencyConfig) {
  const { root, child, owner } = build(childPolicy, ownerPolicy)
  const plan = resolveIncludePlan(root as never, "list", parseIncludeParameter(path))
  const targets = new Map<unknown, unknown>([[(root as any).relations.children.target(), { readConsistency: childPolicy }], [(child as any).relations.owner.target(), { readConsistency: ownerPolicy }]])
  void owner
  const config = { root, targets } as unknown as CrudIncludeConfig
  return prepareRequestedIncludes({ config, plan, request: new Request("https://t.test/x"), context: {} as never, persistence: {} as never, consistency: declaration as never })
}

const BOUNDED = (maxLagMs: number) => ({ class: "bounded-stale", maxLagMs })

describe("includes accept the class the root declared", () => {
  it("refuses a class the to-many target's list route does not accept, naming the path", async () => {
    await expect(run("children", "eventual", { list: { allow: ["strong"] } })).rejects.toThrow(/include children .*does not accept consistency=eventual/)
    await expect(run("children", BOUNDED(5000), { list: { allow: ["strong"] } })).rejects.toBeInstanceOf(ValidationError)
  })

  it("accepts the default allowlist for strong, session and eventual, and refuses bounded-stale on an entity that did not opt in", async () => {
    // Authorization is reached (and fails on the empty context), which means the class check passed.
    for (const name of ["strong", "session", "eventual"]) await expect(run("children", name)).rejects.not.toBeInstanceOf(ValidationError)
    await expect(run("children", BOUNDED(5000))).rejects.toBeInstanceOf(ValidationError)
  })

  it("refuses a bound below the target's floor, and accepts one at it", async () => {
    const policy: EntityReadConsistencyConfig = { list: { allow: ["bounded-stale"], minLagMs: 2000 } }
    await expect(run("children", BOUNDED(1999), policy)).rejects.toThrow(/requires maxLagMs of at least 2000/)
    await expect(run("children", BOUNDED(2000), policy)).rejects.not.toBeInstanceOf(ValidationError)
  })

  it("checks every level: a nested to-one target uses its detail route", async () => {
    const child: EntityReadConsistencyConfig = { list: { allow: ["bounded-stale"], minLagMs: 100 } }
    await expect(run("children,children.owner", BOUNDED(100), child, { detail: { allow: ["strong"] } })).rejects.toThrow(/include children\.owner .*ic_owner/)
    await expect(run("children,children.owner", BOUNDED(100), child, { detail: { allow: ["bounded-stale"], minLagMs: 101 } })).rejects.toThrow(/at least 101/)
  })

  it("does not check anything when the root declared no class", async () => {
    const check = vi.fn()
    const { root } = build({ list: { allow: ["strong"] } })
    const plan = resolveIncludePlan(root as never, "list", parseIncludeParameter("children"))
    const targets = new Map<unknown, unknown>([[(root as any).relations.children.target(), { readConsistency: { list: { allow: ["strong"] } } }]])
    await expect(prepareRequestedIncludes({ config: { root, targets } as never, plan, request: new Request("https://t.test/x"), context: {} as never, persistence: { check } as never })).rejects.not.toBeInstanceOf(ValidationError)
  })

  it("refuses a target the config does not know, instead of reading it", async () => {
    const { root } = build()
    const plan = resolveIncludePlan(root as never, "list", parseIncludeParameter("children"))
    await expect(prepareRequestedIncludes({ config: { root, targets: new Map() } as never, plan, request: new Request("https://t.test/x"), context: {} as never, persistence: {} as never, consistency: "strong" })).rejects.toThrow(/not an include target/)
  })
})
