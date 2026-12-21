import { expect, it } from "vitest"
import { outboxClaimFence } from "@xonava/core/events"
import type { OutboxDeliveryRecord, OutboxStore, OutboxTableRetentionPort } from "@xonava/core/events"

const HOUR = 3_600_000
const MINUTE = 60_000
const SCOPE = "fscope:v1:retention" as OutboxDeliveryRecord["scopeId"]

export interface OutboxTableRetentionDriver {
  /** Property-name suffix, e.g. "postgres". */
  readonly label: string
  readonly retention: OutboxTableRetentionPort
  /** The fenced outbox delivery store the retention consults. */
  readonly delivery: OutboxStore
  reset(): Promise<void>
  /** Inserts an outbox row for `id` in SCOPE whose createdAt is `ageMs` before the DATABASE's now. */
  insert(id: string, ageMs: number): Promise<void>
  /** Ids of the stored outbox rows, sorted. */
  ids(): Promise<string[]>
}

export const OUTBOX_RETENTION_SCOPE = SCOPE

/** Outbox-table retention on a real database: only rows whose event the delivery store reports published are deleted. */
export function defineOutboxTableRetentionScenarios(driver: OutboxTableRetentionDriver): void {
  const { delivery } = driver
  const key = (id: string) => ({ messageId: id, scopeId: SCOPE })
  const append = (id: string) => delivery.append({ envelope: { messageId: id, eventType: "order.placed", payloadVersion: 1, payload: { id } } as never, scopeId: SCOPE, idempotencyKey: `k-${id}`, state: "pending", attempt: 0, claim: null })
  const published = async (id: string) => {
    await append(id)
    const claimed = await delivery.claim(key(id), "relay", MINUTE)
    await delivery.markPublished(key(id), outboxClaimFence(claimed!)!)
  }
  const deadLettered = async (id: string) => {
    await append(id)
    const claimed = await delivery.claim(key(id), "relay", MINUTE)
    await delivery.recordFailure(key(id), outboxClaimFence(claimed!)!, "BROKER_DOWN", 0, 1)
  }

  it(`outbox table prune deletes only old rows whose event is published (${driver.label})`, async () => {
    await driver.reset()
    await published("old-published")
    await driver.insert("old-published", 2 * HOUR)
    await append("old-pending")
    await driver.insert("old-pending", 2 * HOUR)
    await append("old-claimed").then(() => delivery.claim(key("old-claimed"), "relay", MINUTE))
    await driver.insert("old-claimed", 2 * HOUR)
    await deadLettered("old-dead")
    await driver.insert("old-dead", 2 * HOUR)
    await driver.insert("old-never-relayed", 2 * HOUR)
    await published("new-published")
    await driver.insert("new-published", 10 * MINUTE)

    expect(await driver.retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 1, undelivered: 4 })
    expect(await driver.ids()).toEqual(["new-published", "old-claimed", "old-dead", "old-never-relayed", "old-pending"])
    expect(await driver.retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 0, undelivered: 4 })
    // Once the relay publishes a kept row, the next prune deletes it.
    const claimed = await delivery.claim(key("old-pending"), "relay", MINUTE)
    await delivery.markPublished(key("old-pending"), outboxClaimFence(claimed!)!)
    expect(await driver.retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 1, undelivered: 3 })
    expect(await driver.ids()).not.toContain("old-pending")
  })

  it(`outbox table prune examines at most limit old rows, oldest first (${driver.label})`, async () => {
    await driver.reset()
    for (const [id, age] of [["a", 5 * HOUR], ["b", 4 * HOUR], ["c", 3 * HOUR]] as const) {
      await published(id)
      await driver.insert(id, age)
    }
    expect(await driver.retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 2, undelivered: 0 })
    expect(await driver.ids()).toEqual(["c"])
    expect(await driver.retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 1, undelivered: 0 })
    expect(await driver.ids()).toEqual([])
  })

  it(`outbox table prune moves past a head of undelivered rows instead of re-reading it, and starts over at the end (${driver.label})`, async () => {
    await driver.reset()
    for (const [index, id] of ["u1", "u2", "u3"].entries()) {
      await append(id)
      await driver.insert(id, 6 * HOUR - index * MINUTE)
    }
    for (const [index, id] of ["p1", "p2", "p3"].entries()) {
      await published(id)
      await driver.insert(id, 4 * HOUR - index * MINUTE)
    }
    // limit 2: the first page is two undelivered rows, which used to block every later page.
    expect(await driver.retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 0, undelivered: 2 })
    expect(await driver.retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 1, undelivered: 1 })
    expect(await driver.retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 2, undelivered: 0 })
    expect(await driver.ids()).toEqual(["u1", "u2", "u3"])
    // A full page does not say where the end is: the next call finds nothing past it, and the sweep starts over at the oldest row.
    expect(await driver.retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 0, undelivered: 0 })
    // So a row published in the meantime is found.
    const claimed = await delivery.claim(key("u1"), "relay", MINUTE)
    await delivery.markPublished(key("u1"), outboxClaimFence(claimed!)!)
    expect(await driver.retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 1, undelivered: 1 })
    expect(await driver.ids()).toEqual(["u2", "u3"])
  })

  it(`delivery getMany returns what get returns for every key, in key order, null where there is no record (${driver.label})`, async () => {
    await driver.reset()
    await published("g-published")
    await append("g-pending")
    await deadLettered("g-dead")
    const keys = ["g-dead", "g-missing", "g-published", "g-pending", "g-dead"].map(key)
    const many = await delivery.getMany!(keys)
    expect(many).toEqual(await Promise.all(keys.map((entry) => delivery.get(entry))))
    expect(many.map((record) => record?.state ?? null)).toEqual(["dead_lettered", null, "published", "pending", "dead_lettered"])
    expect(await delivery.getMany!([])).toEqual([])
  })

  it(`overlapping outbox table prunes delete each delivered row once (${driver.label})`, async () => {
    await driver.reset()
    const ids = Array.from({ length: 12 }, (_, index) => `row-${String(index).padStart(2, "0")}`)
    for (const id of ids) {
      await published(id)
      await driver.insert(id, 2 * HOUR)
    }
    const results = await Promise.all(Array.from({ length: 3 }, () => driver.retention.prune({ olderThanMs: HOUR })))
    expect(results.reduce((sum, result) => sum + result.deleted, 0)).toBe(12)
    expect(await driver.ids()).toEqual([])
  })

  it(`outbox table prune refuses invalid requests without deleting (${driver.label})`, async () => {
    await driver.reset()
    await published("old")
    await driver.insert("old", 2 * HOUR)
    for (const request of [{ olderThanMs: 0 }, { olderThanMs: 1.5 }, { olderThanMs: HOUR, limit: 0 }, { olderThanMs: HOUR, limit: 10_001 }]) {
      await expect(driver.retention.prune(request), JSON.stringify(request)).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
    }
    expect(await driver.ids()).toEqual(["old"])
  })
}
