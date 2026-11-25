import { describe, expect, it } from "vitest"
import { isUnrestrictedMutationPlan } from "@xonava/core/security"
import { allowCrudMutation } from "../shared"
import { contextFor, fakeRepo, mutationOperation, persistenceOf, widgetEntity } from "./crudUnitHarness"

describe("allowCrudMutation", () => {
  const entity = widgetEntity()

  it("allows with an explicit unrestricted plan limited to the entity's fields when transactions are interactive", async () => {
    const context = await contextFor()
    const decision = allowCrudMutation(mutationOperation(context, persistenceOf(fakeRepo())) as never, entity)
    expect(decision.allowed).toBe(true)
    expect(isUnrestrictedMutationPlan(decision.plan)).toBe(true)
    expect([...decision.plan!.writableFields].sort()).toEqual(Object.keys(entity.fields).sort())
    expect(decision.plan!.scope).toEqual(context.scope)
    expect(decision.plan!.identity).toEqual(context.identity)
  })

  it("allows without a plan on the atomic-batch fallback path, where any plan is refused", async () => {
    const persistence = persistenceOf(fakeRepo(), { interactiveTransactions: false, atomicBatch: true })
    expect(allowCrudMutation(mutationOperation(await contextFor(), persistence) as never, entity)).toEqual({ allowed: true })
  })

  it("allows without a plan when there is no request to bind one to", async () => {
    expect(allowCrudMutation({ persistence: persistenceOf(fakeRepo()) } as never, entity)).toEqual({ allowed: true })
  })
})
