import { describe, expect, it } from "vitest"
import { Predicate } from "@xonava/core/domain"
import type { EntityDescriptor, PersistenceProvider } from "@xonava/core/persistence"
import { listTotalsDescriptor } from "./listTotals.js"

export type UpdatePinnedDriver = {
  /** A provider whose registry maps `listTotalsDescriptor` (id, grp, rank) to a table. */
  provider(): PersistenceProvider
  statements(): readonly string[]
  reset(): void
}

const writes = (statements: readonly string[]) => statements.filter((sql) => /^\s*(update|insert)\b/i.test(sql))
const reads = (statements: readonly string[]) => statements.filter((sql) => /^\s*select\b/i.test(sql))

/**
 * A single-row update whose filter pins the primary key issues the UPDATE alone: the candidate lookup that would only repeat the
 * UPDATE's own filter is gone, and every outcome (updated, not found, several rows) is unchanged.
 */
export function defineUpdatePinnedSuite(label: string, driver: UpdatePinnedDriver): void {
  describe(`${label} single-row update statements`, () => {
    const repo = () => driver.provider().repository(listTotalsDescriptor as EntityDescriptor<Record<string, unknown>>) as unknown as {
      insert(row: Record<string, unknown>): Promise<Record<string, unknown>>
      updateOneWhereReturning(filter: unknown, patch: Record<string, unknown>): Promise<Record<string, unknown> | null>
    }

    it("updates a primary-key-pinned row with one statement and answers not found for a missing row", async () => {
      await repo().insert({ id: "pin-1", grp: "a", rank: 1 })
      await repo().insert({ id: "pin-2", grp: "a", rank: 2 })
      driver.reset()
      const updated = await repo().updateOneWhereReturning(Predicate.and(Predicate.eq("id", "pin-1"), Predicate.eq("grp", "a")), { rank: 10 })
      expect(updated).toMatchObject({ id: "pin-1", rank: 10 })
      expect(reads(driver.statements())).toHaveLength(0)
      expect(writes(driver.statements())).toHaveLength(1)
      expect(await repo().updateOneWhereReturning(Predicate.eq("id", "pin-missing"), { rank: 1 })).toBeNull()
      expect(await repo().updateOneWhereReturning(Predicate.and(Predicate.eq("id", "pin-1"), Predicate.eq("grp", "other")), { rank: 1 })).toBeNull()
    })

    it("still looks the candidate up, and refuses several matches, for a filter that does not pin the key", async () => {
      driver.reset()
      await expect(repo().updateOneWhereReturning(Predicate.eq("grp", "a"), { rank: 5 })).rejects.toThrow(/matched multiple rows/)
      expect(reads(driver.statements())).toHaveLength(1)
      expect(writes(driver.statements())).toHaveLength(0)
      await expect(repo().updateOneWhereReturning(Predicate.or(Predicate.eq("id", "pin-1"), Predicate.eq("id", "pin-2")), { rank: 5 })).rejects.toThrow(/matched multiple rows/)
    })
  })
}
