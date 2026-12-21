import { expect, it } from "vitest"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import type { OutboxRecord, OutboxSink } from "@xonava/core/events"

const scope = { kind: "platform", platformKey: "append-many" } as const

export interface OutboxAppendManyDriver {
  /** Property-name suffix, e.g. "postgres". */
  readonly label: string
  /** An outbox sink on the shipped table, and the number of statements it has issued since `statements()` was last read. */
  openSink(): { sink: OutboxSink; statements(): number }
  reset(): Promise<void>
  /** Every stored outbox row as one comparable string (identity, fingerprint, event columns), sorted. */
  snapshot(): Promise<string[]>
}

const record = (id: string, key: string, payload: Record<string, unknown> = { id }): OutboxRecord => ({
  kind: "internal", id, type: "item.created", version: 1, tenantId: null, scope, scopeId: encodeExecutionScopeId(scope),
  aggregateType: "item", aggregateId: id, payload, idempotencyKey: key, occurredAt: new Date("2026-12-01T00:00:00.000Z"),
}) as OutboxRecord

/**
 * `appendMany` against `append` on a real database: the same rows and the same refusals, in a fixed number of statements.
 * The differential runs the same scenario twice, once record by record and once as a batch, and compares the tables.
 */
export function defineOutboxAppendManyScenarios(driver: OutboxAppendManyDriver): void {
  const fresh = Array.from({ length: 12 }, (_, index) => record(`am-${index}`, `key-${index}`))

  it(`appendMany stores the same rows as append for every record (${driver.label})`, async () => {
    await driver.reset()
    const sequential = driver.openSink()
    for (const entry of fresh) await sequential.sink.append(entry)
    const expected = await driver.snapshot()
    await driver.reset()
    const batched = driver.openSink()
    await batched.sink.appendMany!(fresh)
    expect(await driver.snapshot()).toEqual(expected)
    expect(expected).toHaveLength(fresh.length)
  })

  it(`appendMany costs a fixed number of statements however many records it stages (${driver.label})`, async () => {
    await driver.reset()
    const sequential = driver.openSink()
    for (const entry of fresh) await sequential.sink.append(entry)
    await driver.reset()
    const batched = driver.openSink()
    await batched.sink.appendMany!(fresh)
    // Round trips before: one INSERT per record (plus a read-back each on MySQL). After: one INSERT for the batch, at most one read.
    expect(sequential.statements()).toBeGreaterThanOrEqual(fresh.length)
    expect(batched.statements()).toBeLessThanOrEqual(driver.label === "d1" ? 4 : 2)
    expect(batched.statements()).toBeLessThan(sequential.statements())
  })

  it(`appendMany replays are idempotent, including a repeat inside the batch, and add no rows (${driver.label})`, async () => {
    await driver.reset()
    const { sink } = driver.openSink()
    await sink.appendMany!(fresh.slice(0, 4))
    const before = await driver.snapshot()
    await sink.appendMany!([fresh[1]!, fresh[4]!, fresh[4]!, fresh[0]!])
    expect(await driver.snapshot()).toHaveLength(before.length + 1)
    await sink.appendMany!([])
  })

  it(`appendMany refuses a reused key with a different event exactly as append does (${driver.label})`, async () => {
    await driver.reset()
    const { sink } = driver.openSink()
    await sink.append(record("am-a", "key-a"))
    const clash = record("am-b", "key-a", { other: true })
    const viaAppend = await sink.append(clash).then(() => undefined, (error: unknown) => error as Error)
    const viaBatch = await sink.appendMany!([record("am-c", "key-c"), clash]).then(() => undefined, (error: unknown) => error as Error)
    expect(viaAppend?.name).toBe("ConflictError")
    expect(viaBatch?.name).toBe(viaAppend?.name)
    expect(viaBatch?.message).toBe(viaAppend?.message)
    // The clash is also caught when both records are new to the table and collide inside one batch.
    await driver.reset()
    const inBatch = await driver.openSink().sink.appendMany!([record("am-d", "key-d"), record("am-e", "key-d", { other: true })]).then(() => undefined, (error: unknown) => error as Error)
    expect(inBatch?.name).toBe("ConflictError")
  })
}
