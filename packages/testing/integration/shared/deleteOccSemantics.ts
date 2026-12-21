import { expect, it } from "vitest"
import { Predicate, type PredicateNode } from "@xonava/core/domain"

export type OccItem = { id: string; name: string; version: number }

/** The repository surface the delete/OCC rule is asserted through (the same on every database). */
export interface OccRepository {
  insert(data: Partial<OccItem>): Promise<unknown>
  findById(id: string): Promise<OccItem | null>
  delete(id: string, options?: { optimisticConcurrency?: { expectedVersion: number }; idempotent?: boolean }): Promise<void>
  deleteWhere(filter: PredicateNode, options?: { optimisticConcurrency?: { expectedVersion: number }; maxRows?: number }): Promise<{ deletedCount: number }>
}

export interface DeleteOccDriver {
  label: string
  repo: () => OccRepository
  reset: () => Promise<void>
  /** Raises the stored version by one, outside the repository. */
  bump: (id: string) => Promise<void>
  /** The same table through an unversioned entity (a versioned delete is one row), for the capped-delete scenarios. */
  plain: () => OccRepository
  /** The unversioned repository over a connection that counts the statements it issues. */
  counted: () => { repo: OccRepository; statements: () => number }
  /** Ids still stored, sorted. */
  ids: () => Promise<string[]>
}

const id = (value: string) => Predicate.eq("id", value)

/**
 * Rule (docs/spec/transactions-and-occ.md): a delete with an expected version on an existing row with a different version is
 * OPTIMISTIC_CONCURRENCY_FAILED and leaves the row; on a missing row it is NOT_FOUND. Identical on every database.
 */
export function defineDeleteOccSemantics(driver: DeleteOccDriver): void {
  const seed = async (rowId: string, bumps = 0) => {
    await driver.reset()
    const repo = driver.repo()
    await repo.insert({ id: rowId, name: "n", version: 1 })
    for (let i = 0; i < bumps; i++) await driver.bump(rowId)
    return repo
  }

  it(`delete with a stale version on an existing row is OPTIMISTIC_CONCURRENCY_FAILED and keeps the row (${driver.label})`, async () => {
    const repo = await seed("a", 1)
    await expect(repo.delete("a", { optimisticConcurrency: { expectedVersion: 1 } })).rejects.toMatchObject({ code: "OPTIMISTIC_CONCURRENCY_FAILED" })
    expect(await repo.findById("a")).toMatchObject({ id: "a", version: 2 })
  })

  it(`delete on a missing row is NOT_FOUND (${driver.label})`, async () => {
    const repo = await seed("a")
    await expect(repo.delete("missing", { optimisticConcurrency: { expectedVersion: 1 } })).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it(`idempotent delete forgives a missing row but never a stale version (${driver.label})`, async () => {
    const repo = await seed("a", 1)
    await expect(repo.delete("missing", { optimisticConcurrency: { expectedVersion: 1 }, idempotent: true })).resolves.toBeUndefined()
    await expect(repo.delete("a", { optimisticConcurrency: { expectedVersion: 1 }, idempotent: true })).rejects.toMatchObject({ code: "OPTIMISTIC_CONCURRENCY_FAILED" })
    expect(await repo.findById("a")).not.toBeNull()
  })

  it(`delete with the current version removes the row (${driver.label})`, async () => {
    const repo = await seed("a", 1)
    await repo.delete("a", { optimisticConcurrency: { expectedVersion: 2 } })
    expect(await repo.findById("a")).toBeNull()
  })

  it(`deleteWhere follows the same rule (${driver.label})`, async () => {
    const repo = await seed("a", 1)
    await expect(repo.deleteWhere(id("a"), { optimisticConcurrency: { expectedVersion: 1 } })).rejects.toMatchObject({ code: "OPTIMISTIC_CONCURRENCY_FAILED" })
    await expect(repo.deleteWhere(id("missing"), { optimisticConcurrency: { expectedVersion: 1 } })).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(await repo.findById("a")).not.toBeNull()
    await expect(repo.deleteWhere(id("a"), { optimisticConcurrency: { expectedVersion: 2 } })).resolves.toEqual({ deletedCount: 1 })
  })
}

/** `deleteWhere`: the deleted rows are counted without being shipped back, `maxRows` bounds one call, and a cap never changes which rows match. */
export function defineDeleteWhereCap(driver: DeleteOccDriver): void {
  const many = async (n: number) => {
    await driver.reset()
    const repo = driver.plain()
    for (let i = 0; i < n; i++) await repo.insert({ id: `r${String(i).padStart(2, "0")}`, name: i < n - 2 ? "x" : "keep", version: 1 })
    return repo
  }
  const matching = Predicate.eq("name", "x")

  it(`deleteWhere deletes every match in one statement and reports the count (${driver.label})`, async () => {
    await many(10)
    const { repo, statements } = driver.counted()
    expect(await repo.deleteWhere(matching)).toEqual({ deletedCount: 8 })
    expect(statements()).toBe(1)
    expect(await driver.ids()).toEqual(["r08", "r09"])
  })

  it(`deleteWhere with maxRows deletes at most that many matches per call until none are left (${driver.label})`, async () => {
    await many(10)
    const { repo, statements } = driver.counted()
    expect(await repo.deleteWhere(matching, { maxRows: 3 })).toEqual({ deletedCount: 3 })
    expect(await driver.ids()).toHaveLength(7)
    expect(await repo.deleteWhere(matching, { maxRows: 3 })).toEqual({ deletedCount: 3 })
    expect(await repo.deleteWhere(matching, { maxRows: 3 })).toEqual({ deletedCount: 2 })
    expect(await repo.deleteWhere(matching, { maxRows: 3 })).toEqual({ deletedCount: 0 })
    expect(await driver.ids()).toEqual(["r08", "r09"])
    expect(statements()).toBe(4)
  })

  it(`deleteWhere refuses a maxRows that is not a positive integer and deletes nothing (${driver.label})`, async () => {
    const repo = await many(4)
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(repo.deleteWhere(matching, { maxRows: bad })).rejects.toMatchObject({ code: "VALIDATION_ERROR" })
    }
    expect(await driver.ids()).toHaveLength(4)
  })
}

export interface InsertRoundTripsDriver {
  label: string
  /** A repository from the adapter's persistence provider (the production path), over a connection that counts its statements. */
  provided: () => { repo: OccRepository; statements: () => number }
  reset: () => Promise<void>
  /** The statements one insert costs on this database: 1 where the row comes back with the INSERT, 2 where it is read back. */
  insertStatements: number
}

/** `insert` returns the stored row exactly as a read of it does, and costs the statements the database allows. */
export function defineInsertRoundTrips(driver: InsertRoundTripsDriver): void {
  it(`insert returns the row a read returns, in ${driver.insertStatements} statement(s) (${driver.label})`, async () => {
    await driver.reset()
    const { repo, statements } = driver.provided()
    const inserted = await repo.insert({ id: "ins-1", name: "n", version: 1 })
    expect(statements()).toBe(driver.insertStatements)
    expect(inserted).toEqual({ id: "ins-1", name: "n", version: 1 })
    expect(await repo.findById("ins-1")).toEqual(inserted)
  })

  it(`insert of a duplicate key is the same conflict as before and stores nothing more (${driver.label})`, async () => {
    await driver.reset()
    const { repo } = driver.provided()
    await repo.insert({ id: "ins-2", name: "first", version: 1 })
    await expect(repo.insert({ id: "ins-2", name: "second", version: 1 })).rejects.toMatchObject({ code: "CONFLICT" })
    expect(await repo.findById("ins-2")).toEqual({ id: "ins-2", name: "first", version: 1 })
  })
}
