import { expect } from "vitest"
import { BusinessRuleError, ConflictError, ConfigurationError, OperationContextInactiveError, UnsupportedCapabilityError, encodeExecutionScopeId } from "@xonava/core/domain"
import { commitOnlyEffect, createOperationContext, retrySafeEffect, runOperation, type MutationOperationContext, type StandardMutationOperationDefinition } from "@xonava/core/operation"
import { allowUnrestricted } from "./allowUnrestricted.js"
import { createBarrier, effectFor, environmentFor, sleep, type WholeOperationRetryHarness } from "./wholeOperationRetry.js"
import { nestedItemEntity, scope, type NestedDurableEffectsHarness } from "./nestedDurableEffects.js"

const actor = { id: "savepoint-user", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
const allow = allowUnrestricted("id", "name")
const retryAllow = allowUnrestricted("id", "amount")
const declared = { kind: "standard", mode: "required", savepoints: true } as const
type Definition<T> = StandardMutationOperationDefinition<Record<string, never>, T>

const environment = (harness: NestedDurableEffectsHarness, prefix: string) => ({
  ...createOperationContext({ persistence: harness.persistence, runtimeCapabilities: { deferredExecution: true, cache: false }, auditSinkFactory: harness.auditSinkFactory, outboxSinkFactory: harness.outboxSinkFactory }),
  request: { requestId: `${prefix}-request`, correlationId: `${prefix}-correlation`, identity: { actor, subject: actor }, scope, scopeId: encodeExecutionScopeId(scope) } as never,
})

const outboxFor = (id: string) => ({ name: `outbox-${id}`, outbox: { kind: "internal" as const, type: "savepoint.test", version: 1, tenantId: null, scope, scopeId: encodeExecutionScopeId(scope), aggregateType: "nestedItem", aggregateId: id, payload: { id }, idempotencyKey: `savepoint-${id}` } })

/** A child that writes a row, an audit record (atomic) and an outbox record: all three must follow its savepoint. */
const child: StandardMutationOperationDefinition<string, string> = {
  key: "savepoint-child", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" },
  audit: { action: "savepoint.child.create", resourceType: "nestedItem", auditGuarantee: "atomic", resolveResourceId: ({ input }) => input },
  execute: async ({ operation, input }) => {
    await operation.persistence.repository(nestedItemEntity).insert({ id: input, name: "child" })
    operation.addDurableEffect(outboxFor(input))
    return input
  },
}

const insert = async (context: MutationOperationContext, id: string) => context.persistence.repository(nestedItemEntity).insert({ id, name: id })

let sequence = 0
const mutation = <T>(execute: Definition<T>["execute"]): Definition<T> => ({ key: `savepoint-operation-${++sequence}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: declared, execute })

export interface SavepointExpectations {
  /**
   * PostgreSQL aborts the whole transaction on a failed statement until a rollback to a savepoint, so a step that swallows a
   * database error and returns is reported failed (its release is refused). MySQL does not abort: such a step succeeds.
   */
  readonly swallowedDatabaseErrorFailsStep: boolean
}

/**
 * Real savepoints on a real database: a failed step drops its row, the rows, audit and outbox records of the nested operation it
 * invoked, its outbox record and its effects; the operation continues on the same transaction and commits what is left.
 */
export async function assertSavepoints(harness: NestedDurableEffectsHarness, prefix: string, expectations: SavepointExpectations): Promise<void> {
  const ran: string[] = []
  const id = (name: string) => `${prefix}-${name}`
  const caught: unknown[] = []

  // 1. A failed step drops everything it did; a kept step joins the operation.
  await runOperation({
    operation: environment(harness, `${prefix}-1`),
    definition: mutation(async ({ operation }) => {
      await insert(operation, id("root"))
      await operation.savepoint(async (step) => {
        await insert(step, id("dropped"))
        await step.invoke(child, id("dropped-child"))
        step.addDurableEffect(outboxFor(id("dropped")))
        await step.addEffect(commitOnlyEffect({ name: "dropped", run: async () => { ran.push("dropped-commit-only") } }))
        await step.addEffect(retrySafeEffect({ name: "dropped", run: async () => { ran.push("dropped-retry-safe") } }))
        throw new BusinessRuleError("the step failed")
      }).catch((error: unknown) => { caught.push(error) })
      // The transaction is usable after the rollback to the savepoint, and the operation carries on.
      await insert(operation, id("after"))
      await operation.savepoint(async (step) => {
        await insert(step, id("kept"))
        await step.invoke(child, id("kept-child"))
        step.addDurableEffect(outboxFor(id("kept")))
        await step.addEffect(retrySafeEffect({ name: "kept", run: async () => { ran.push("kept-retry-safe") } }))
        await step.addEffect(commitOnlyEffect({ name: "kept", run: async () => { ran.push("kept-commit-only") } }))
      })
      return "done"
    }),
    input: {},
  })
  expect(caught).toHaveLength(1)
  expect(caught[0]).toBeInstanceOf(BusinessRuleError)
  expect(await harness.counts(id("root"))).toEqual({ items: 1, audit: 0, outbox: 0 })
  expect(await harness.counts(id("after"))).toEqual({ items: 1, audit: 0, outbox: 0 })
  expect(await harness.counts(id("dropped"))).toEqual({ items: 0, audit: 0, outbox: 0 })
  expect(await harness.counts(id("dropped-child"))).toEqual({ items: 0, audit: 0, outbox: 0 })
  expect(await harness.counts(id("kept"))).toEqual({ items: 1, audit: 0, outbox: 1 })
  expect(await harness.counts(id("kept-child"))).toEqual({ items: 1, audit: 1, outbox: 1 })
  expect(ran).toEqual(["kept-retry-safe", "kept-commit-only"])

  // 2. Nested savepoints: an inner step that failed is dropped alone; one that succeeded is dropped with the outer step that failed.
  await runOperation({
    operation: environment(harness, `${prefix}-2`),
    definition: mutation(async ({ operation }) => {
      await operation.savepoint(async (outer) => {
        await insert(outer, id("outer-kept"))
        await outer.savepoint(async (inner) => { await insert(inner, id("inner-kept")) })
        await outer.savepoint(async (inner) => { await insert(inner, id("inner-dropped")); throw new Error("inner failed") }).catch(() => undefined)
        await insert(outer, id("outer-kept-2"))
      })
      await operation.savepoint(async (outer) => {
        await insert(outer, id("outer-dropped"))
        await outer.savepoint(async (inner) => { await insert(inner, id("inner-succeeded-then-dropped")) })
        throw new Error("outer failed")
      }).catch(() => undefined)
    }),
    input: {},
  })
  for (const kept of ["outer-kept", "inner-kept", "outer-kept-2"]) expect((await harness.counts(id(kept))).items).toBe(1)
  for (const dropped of ["inner-dropped", "outer-dropped", "inner-succeeded-then-dropped"]) expect((await harness.counts(id(dropped))).items).toBe(0)

  // 3. A real database error (unique violation) inside a step drops the step and leaves the transaction usable.
  const conflict: unknown[] = []
  await runOperation({
    operation: environment(harness, `${prefix}-3`),
    definition: mutation(async ({ operation }) => {
      await insert(operation, id("unique"))
      await operation.savepoint(async (step) => { await insert(step, id("before-conflict")); await insert(step, id("unique")) }).catch((error: unknown) => { conflict.push(error) })
      await insert(operation, id("after-conflict"))
    }),
    input: {},
  })
  expect(conflict[0]).toBeInstanceOf(ConflictError)
  expect((await harness.counts(id("before-conflict"))).items).toBe(0)
  expect((await harness.counts(id("unique"))).items).toBe(1)
  expect((await harness.counts(id("after-conflict"))).items).toBe(1)

  // 4. A step that swallows a database error and returns: the dialect decides whether it can still be called successful.
  const swallowed: string[] = []
  await runOperation({
    operation: environment(harness, `${prefix}-4`),
    definition: mutation(async ({ operation }) => {
      await insert(operation, id("swallow-root"))
      const outcome = await operation.savepoint(async (step) => {
        await insert(step, id("swallow-written"))
        await insert(step, id("swallow-root")).catch(() => undefined)
      }).then(() => "kept", () => "dropped")
      swallowed.push(outcome)
      await insert(operation, id("swallow-after"))
    }),
    input: {},
  })
  expect(swallowed).toEqual([expectations.swallowedDatabaseErrorFailsStep ? "dropped" : "kept"])
  expect((await harness.counts(id("swallow-written"))).items).toBe(expectations.swallowedDatabaseErrorFailsStep ? 0 : 1)
  expect((await harness.counts(id("swallow-after"))).items).toBe(1)
}

/** Contexts cannot be used out of turn: nothing written by a refused use reaches the database. */
export async function assertSavepointContextsAreGuarded(harness: NestedDurableEffectsHarness, prefix: string): Promise<void> {
  const id = (name: string) => `${prefix}-${name}`
  let leaked: MutationOperationContext | undefined
  const refusals: Record<string, unknown> = {}
  await runOperation({
    operation: environment(harness, `${prefix}-guard`),
    definition: mutation(async ({ operation }) => {
      await operation.savepoint(async (step) => {
        leaked = step
        // The parent context, while its step runs.
        refusals.parentInsert = await insert(operation, id("parent-in-child")).then(() => "written", (error: unknown) => error)
        refusals.parentSavepoint = await operation.savepoint(async () => "ran").then(() => "ran", (error: unknown) => error)
        await insert(step, id("legit"))
      })
      // The step's context, after it ended.
      refusals.endedInsert = await insert(leaked!, id("ended")).then(() => "written", (error: unknown) => error)
      refusals.endedSavepoint = await leaked!.savepoint(async () => "ran").then(() => "ran", (error: unknown) => error)
      // Two steps at once on one transaction: the second is refused, the first completes.
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const first = operation.savepoint(async (step) => { await gate; await insert(step, id("first")) })
      refusals.concurrent = await operation.savepoint(async (step) => { await insert(step, id("second")) }).then(() => "ran", (error: unknown) => error)
      release()
      await first
    }),
    input: {},
  })
  for (const key of ["parentInsert", "parentSavepoint", "endedInsert", "endedSavepoint", "concurrent"]) expect(refusals[key], key).toBeInstanceOf(OperationContextInactiveError)
  expect((await harness.counts(id("legit"))).items).toBe(1)
  expect((await harness.counts(id("first"))).items).toBe(1)
  for (const refused of ["parent-in-child", "ended", "second"]) expect((await harness.counts(id(refused))).items, refused).toBe(0)

  // Not declared: refused before any statement.
  const undeclared: unknown[] = []
  await runOperation({
    operation: environment(harness, `${prefix}-undeclared`),
    definition: { ...mutation(async ({ operation }) => { await operation.savepoint(async (step) => { await insert(step, id("undeclared")) }).catch((error: unknown) => { undeclared.push(error) }) }), atomicity: { kind: "standard", mode: "required" } },
    input: {},
  })
  expect(undeclared[0]).toBeInstanceOf(ConfigurationError)
  expect((await harness.counts(id("undeclared"))).items).toBe(0)
}

/** The authorization plan binds a step exactly as it binds the operation. */
export async function assertSavepointRespectsPlan(harness: NestedDurableEffectsHarness, prefix: string): Promise<void> {
  const outcomes: Record<string, unknown> = {}
  await runOperation({
    operation: environment(harness, `${prefix}-plan`),
    definition: { ...mutation(async ({ operation }) => {
      // The plan lets `id` be written, not `name`.
      const write = async (context: MutationOperationContext, name: string) => context.persistence.repository(nestedItemEntity).insert({ id: `${prefix}-${name}`, name: "x" }).then(() => "written", (error: unknown) => error)
      outcomes.outside = await write(operation, "plan-outside")
      outcomes.inside = await operation.savepoint(async (step) => { const result = await write(step, "plan-inside"); if (result !== "written") throw result }).then(() => "written", (error: unknown) => error)
    }), authorization: allowUnrestricted("id") },
    input: {},
  })
  expect(outcomes.outside).toBeInstanceOf(Error)
  expect(outcomes.inside).toBeInstanceOf(Error)
  expect((outcomes.inside as Error).name).toBe((outcomes.outside as Error).name)
  expect((await harness.counts(`${prefix}-plan-outside`)).items).toBe(0)
  expect((await harness.counts(`${prefix}-plan-inside`)).items).toBe(0)
}

/** A provider that cannot prove savepoints (D1) refuses the operation before authorization, `execute` or any statement. */
export async function assertSavepointsRefusedWithoutTransactions(harness: NestedDurableEffectsHarness, prefix: string): Promise<void> {
  let ran = false
  const error = await runOperation({
    operation: environment(harness, `${prefix}-refused`),
    definition: { ...mutation(async ({ operation }) => { ran = true; await operation.savepoint(async (step) => { await insert(step, `${prefix}-refused`) }) }), authorization: { authorize: async () => { ran = true; return { allowed: false as const } } } },
    input: {},
  }).then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(UnsupportedCapabilityError)
  expect(ran).toBe(false)
  expect(await harness.counts(`${prefix}-refused`)).toEqual({ items: 0, audit: 0, outbox: 0 })
}

/**
 * A real deadlock inside a step. PostgreSQL aborts only the victim's statement: the savepoint rolls back, the step is dropped, the
 * victim's operation continues and the other commits, so no retry is needed. InnoDB rolls back the victim's whole transaction, so
 * the rollback to the savepoint fails: the savepoint error is fatal for the operation (even though its caller swallowed the step's
 * error) and carries the deadlock classification, so whole-operation retry replays it and both operations commit.
 */
export async function assertDeadlockInsideSavepoint(harness: WholeOperationRetryHarness, prefix: string, behaviour: "step-dropped" | "operation-retried"): Promise<void> {
  const barrier = createBarrier(2)
  const attempts: Record<string, number> = { first: 0, second: 0 }
  const dropped: string[] = []
  const operation = (name: "first" | "second", lock: string, then: string, amount: number): StandardMutationOperationDefinition<Record<string, never>, number> => ({
    key: `${prefix}-${name}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: retryAllow,
    atomicity: { kind: "standard", mode: "required", savepoints: true, retry: { maxAttempts: 5, on: ["deadlock"], backoff: { initialMs: 10, maxMs: 100 } } },
    execute: async ({ operation: context }) => {
      attempts[name] = attempts[name]! + 1
      const attempt = attempts[name]!
      await context.savepoint(async (step) => {
        const repository = step.persistence.repository(harness.entity)
        await repository.update(lock, { amount })
        step.addDurableEffect(effectFor(`${prefix}-${name}-${attempt}`))
        if (attempt === 1) { await barrier.wait(); await sleep(harness.settleMs ?? 0) }
        await repository.update(then, { amount })
      }).catch((error: unknown) => { dropped.push(name); expect((error as { classification?: string }).classification).toBe("deadlock") })
      return amount
    },
  })
  const results = await Promise.all([
    runOperation({ operation: environmentFor(harness, `${prefix}-1`, { deferredExecution: true }), definition: operation("first", "a", "b", 1), input: {} }),
    runOperation({ operation: environmentFor(harness, `${prefix}-2`, { deferredExecution: true }), definition: operation("second", "b", "a", 2), input: {} }),
  ])
  expect(results).toEqual([1, 2])
  const rows = await harness.rows()
  if (behaviour === "step-dropped") {
    // The victim's step was dropped (its writes undone, its locks released), the survivor's kept; nobody was retried.
    expect(attempts).toEqual({ first: 1, second: 1 })
    expect(dropped).toHaveLength(1)
    const winner = dropped[0] === "first" ? 2 : 1
    expect(rows).toEqual({ a: winner, b: winner })
    const survivor = dropped[0] === "first" ? "second" : "first"
    expect(await harness.outboxCount(`${prefix}-${survivor}-1`)).toBe(1)
    expect(await harness.outboxCount(`${prefix}-${dropped[0]}-1`)).toBe(0)
  } else {
    // The victim's whole attempt was replayed; every operation committed exactly one outbox record (its last attempt's).
    expect(attempts.first! + attempts.second!).toBeGreaterThanOrEqual(3)
    expect(rows.a).toBe(rows.b)
    expect([1, 2]).toContain(rows.a)
    let total = 0
    for (const name of ["first", "second"]) for (let attempt = 1; attempt <= attempts[name]!; attempt += 1) total += await harness.outboxCount(`${prefix}-${name}-${attempt}`)
    expect(total).toBe(2)
  }
}
