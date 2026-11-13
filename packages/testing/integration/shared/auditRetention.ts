import { expect, it } from "vitest"
import type { AuditRetentionPort } from "@xonava/core/events"

const HOUR = 3_600_000

export interface AuditRetentionDriver {
  /** Property-name suffix, e.g. "postgres". */
  readonly label: string
  readonly retention: AuditRetentionPort
  reset(): Promise<void>
  /** Inserts an audit row whose createdAt is `ageMs` before the DATABASE's now. */
  insert(id: string, ageMs: number): Promise<void>
  /** Ids of the stored rows, sorted. */
  ids(): Promise<string[]>
}

/** Audit retention on a real database: which rows go, the batch limit, overlapping calls and validation. */
export function defineAuditRetentionScenarios(driver: AuditRetentionDriver): void {
  it(`audit prune deletes rows older than the retention and keeps newer ones (${driver.label})`, async () => {
    await driver.reset()
    await driver.insert("old-1", 3 * HOUR)
    await driver.insert("old-2", 2 * HOUR)
    await driver.insert("recent", 30 * 60_000)
    await driver.insert("now", 0)
    expect(await driver.retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 2 })
    expect(await driver.ids()).toEqual(["now", "recent"])
    expect(await driver.retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 0 })
    expect(await driver.retention.prune({ olderThanMs: 20 * 60_000 })).toEqual({ deleted: 1 })
    expect(await driver.ids()).toEqual(["now"])
  })

  it(`audit prune deletes at most limit rows per call (${driver.label})`, async () => {
    await driver.reset()
    for (const id of ["a", "b", "c", "d", "e"]) await driver.insert(id, 2 * HOUR)
    expect(await driver.retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 2 })
    expect(await driver.ids()).toHaveLength(3)
    expect(await driver.retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 2 })
    expect(await driver.retention.prune({ olderThanMs: HOUR, limit: 2 })).toEqual({ deleted: 1 })
    expect(await driver.ids()).toEqual([])
  })

  it(`overlapping audit prunes delete each row once (${driver.label})`, async () => {
    await driver.reset()
    const ids = Array.from({ length: 30 }, (_, index) => `row-${String(index).padStart(2, "0")}`)
    for (const id of ids) await driver.insert(id, 2 * HOUR)
    await driver.insert("keep", 0)
    const results = await Promise.all(Array.from({ length: 4 }, () => driver.retention.prune({ olderThanMs: HOUR, limit: 10 })))
    const deleted = results.reduce((sum, result) => sum + result.deleted, 0)
    const left = await driver.ids()
    expect(deleted + left.length).toBe(31)
    expect(left).toContain("keep")
    while ((await driver.retention.prune({ olderThanMs: HOUR, limit: 10 })).deleted > 0) { /* drain */ }
    expect(await driver.ids()).toEqual(["keep"])
  })

  it(`audit prune refuses invalid requests without deleting (${driver.label})`, async () => {
    await driver.reset()
    await driver.insert("old", 2 * HOUR)
    for (const request of [{ olderThanMs: 0 }, { olderThanMs: 1.5 }, { olderThanMs: HOUR, limit: 0 }, { olderThanMs: HOUR, limit: 10_001 }]) {
      await expect(driver.retention.prune(request), JSON.stringify(request)).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
    }
    expect(await driver.ids()).toEqual(["old"])
  })
}
