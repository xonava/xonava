import { expect } from "vitest"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import type { OutboxSinkFactory } from "@xonava/core/events"
import { commitOnlyEffect, createOperationContext, retrySafeEffect, runOperation, type StandardMutationOperationDefinition, type TransactionRetryConfig } from "@xonava/core/operation"
import type { PersistenceProvider, UnversionedEntityDescriptor } from "@xonava/core/persistence"
import { allowUnrestricted } from "./allowUnrestricted.js"

export interface RetryRow { id: string; amount: number }

export interface WholeOperationRetryHarness {
  readonly persistence: PersistenceProvider
  readonly outboxSinkFactory: OutboxSinkFactory
  readonly entity: UnversionedEntityDescriptor<RetryRow>
  /** Row amounts keyed by id. */
  rows(): Promise<Record<string, number>>
  /** Number of outbox records whose aggregate id is `aggregateId`. */
  outboxCount(aggregateId: string): Promise<number>
  /** Delay after the first lock so the database sees the lock cycle (InnoDB needs it). */
  settleMs?: number
}

const scope = { kind: "platform", platformKey: "retry" } as const
const allow = allowUnrestricted("id", "amount")
const actor = { id: "retry-user", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } }

export const environmentFor = (harness: WholeOperationRetryHarness, prefix: string, options: { requireMutationPlan?: boolean; strictEffectTyping?: boolean; deferredExecution?: boolean } = {}) => ({
  ...createOperationContext({ persistence: harness.persistence, runtimeCapabilities: { deferredExecution: options.deferredExecution ?? false, cache: false }, outboxSinkFactory: harness.outboxSinkFactory, ...(options.requireMutationPlan !== undefined ? { requireMutationPlan: options.requireMutationPlan } : {}), ...(options.strictEffectTyping !== undefined ? { strictEffectTyping: options.strictEffectTyping } : {}) }),
  request: { requestId: `${prefix}-request`, correlationId: `${prefix}-correlation`, identity: { actor, subject: actor }, scope, scopeId: encodeExecutionScopeId(scope) } as never,
})

export const effectFor = (key: string) => ({ name: key, outbox: { kind: "internal" as const, type: "retry.test", version: 1, tenantId: null, scope, scopeId: encodeExecutionScopeId(scope), aggregateType: "retryItem", aggregateId: key, payload: { key }, idempotencyKey: `retry-${key}` } })

/** Resolves once `parties` callers have arrived. */
export function createBarrier(parties: number) {
  let arrived = 0
  let release!: () => void
  const open = new Promise<void>((resolve) => { release = resolve })
  return { wait: async () => { if (++arrived === parties) release(); await open } }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Two concurrent operations lock rows `a` and `b` in opposite order, so the
 * database aborts one as a deadlock victim. With whole-operation retry both
 * succeed: the victim's attempt is rolled back (rows, outbox) and replayed,
 * and exactly one outbox record per operation is durable.
 */
export async function assertDeadlockRetried(harness: WholeOperationRetryHarness, prefix: string, retry: TransactionRetryConfig): Promise<{ attempts: Record<string, number> }> {
  const barrier = createBarrier(2)
  const attempts: Record<string, number> = { first: 0, second: 0 }
  const operation = (name: "first" | "second", lock: string, then: string, amount: number): StandardMutationOperationDefinition<Record<string, never>, number> => ({
    key: `${prefix}-${name}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required", retry },
    execute: async ({ operation: context }) => {
      attempts[name] = attempts[name]! + 1
      const repository = context.persistence.repository(harness.entity)
      await repository.update(lock, { amount })
      // Staged in every attempt; the rolled-back attempt's record must not survive nor repeat.
      context.addDurableEffect(effectFor(`${prefix}-${name}`))
      if (attempts[name] === 1) { await barrier.wait(); await sleep(harness.settleMs ?? 0) }
      await repository.update(then, { amount })
      return amount
    },
  })
  const results = await Promise.all([
    runOperation({ operation: environmentFor(harness, `${prefix}-1`), definition: operation("first", "a", "b", 1), input: {} }),
    runOperation({ operation: environmentFor(harness, `${prefix}-2`), definition: operation("second", "b", "a", 2), input: {} }),
  ])
  expect(results).toEqual([1, 2])
  // One operation was the deadlock victim and was replayed; the other committed on its first attempt.
  expect(attempts.first! + attempts.second!).toBeGreaterThanOrEqual(3)
  // Serial equivalence: the later committer's writes win on both rows.
  const rows = await harness.rows()
  expect(rows.a).toBe(rows.b)
  expect([1, 2]).toContain(rows.a)
  expect(await harness.outboxCount(`${prefix}-first`)).toBe(1)
  expect(await harness.outboxCount(`${prefix}-second`)).toBe(1)
  return { attempts }
}

/** The same deadlock without retry surfaces to exactly one caller (control for the retry assertion). */
export async function assertDeadlockSurfacesWithoutRetry(harness: WholeOperationRetryHarness, prefix: string): Promise<void> {
  const barrier = createBarrier(2)
  const operation = (name: string, lock: string, then: string, amount: number): StandardMutationOperationDefinition<Record<string, never>, number> => ({
    key: `${prefix}-${name}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" },
    execute: async ({ operation: context }) => {
      const repository = context.persistence.repository(harness.entity)
      await repository.update(lock, { amount })
      await barrier.wait(); await sleep(harness.settleMs ?? 0)
      await repository.update(then, { amount })
      return amount
    },
  })
  const settled = await Promise.allSettled([
    runOperation({ operation: environmentFor(harness, `${prefix}-1`), definition: operation("first", "a", "b", 1), input: {} }),
    runOperation({ operation: environmentFor(harness, `${prefix}-2`), definition: operation("second", "b", "a", 2), input: {} }),
  ])
  expect(settled.filter((outcome) => outcome.status === "rejected")).toHaveLength(1)
}

/**
 * The same real deadlock, with a typed effect of each kind issued in every attempt before the lock cycle. The victim's
 * first attempt is rolled back and replayed, so the retry-safe effect runs once per attempt (N times) while the
 * commit-only effect runs exactly once per operation, after that operation's commit, and the rolled-back attempt's
 * commit-only effect is never run. Runs under strict effect typing.
 */
export async function assertEffectTypingUnderDeadlockRetry(harness: WholeOperationRetryHarness, prefix: string, retry: TransactionRetryConfig): Promise<void> {
  const barrier = createBarrier(2)
  const attempts: Record<string, number> = { first: 0, second: 0 }
  const retrySafeRuns: Record<string, number> = { first: 0, second: 0 }
  const commitOnlyRuns: Record<string, string[]> = { first: [], second: [] }
  const committedWhenRun: Record<string, Array<Record<string, number>>> = { first: [], second: [] }
  const operation = (name: "first" | "second", lock: string, then: string, amount: number): StandardMutationOperationDefinition<Record<string, never>, number> => ({
    key: `${prefix}-${name}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required", retry },
    execute: async ({ operation: context }) => {
      const attempt = attempts[name] = attempts[name]! + 1
      const repository = context.persistence.repository(harness.entity)
      await repository.update(lock, { amount })
      await context.addEffect(retrySafeEffect({ name: "warm", run: async () => { retrySafeRuns[name] = retrySafeRuns[name]! + 1 } }))
      await context.addEffect(commitOnlyEffect({ name: "notify", run: async () => { commitOnlyRuns[name]!.push(`attempt-${attempt}`); committedWhenRun[name]!.push(await harness.rows()) } }))
      if (attempt === 1) { await barrier.wait(); await sleep(harness.settleMs ?? 0) }
      await repository.update(then, { amount })
      return amount
    },
  })
  const options = { strictEffectTyping: true, deferredExecution: true }
  const results = await Promise.all([
    runOperation({ operation: environmentFor(harness, `${prefix}-1`, options), definition: operation("first", "a", "b", 1), input: {} }),
    runOperation({ operation: environmentFor(harness, `${prefix}-2`, options), definition: operation("second", "b", "a", 2), input: {} }),
  ])
  expect(results).toEqual([1, 2])
  expect(attempts.first! + attempts.second!).toBeGreaterThanOrEqual(3)
  for (const name of ["first", "second"] as const) {
    // N attempts, N runs of the retry-safe effect; exactly one run of the commit-only effect, from the committed (last) attempt.
    expect(retrySafeRuns[name]).toBe(attempts[name])
    expect(commitOnlyRuns[name]).toEqual([`attempt-${attempts[name]}`])
    // It ran after commit: the committed rows were already visible to a separate connection.
    expect(committedWhenRun[name]!).toHaveLength(1)
    expect(committedWhenRun[name]![0]!.a).toBeGreaterThan(0)
    expect(committedWhenRun[name]![0]!.b).toBeGreaterThan(0)
  }
}
