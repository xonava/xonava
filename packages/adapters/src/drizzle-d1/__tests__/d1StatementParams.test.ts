import { beforeEach, describe, expect, it } from "vitest"
import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Predicate, ValidationError, type PredicateNode } from "@xonava/core/domain"
import { createDrizzleD1Adapter, createDrizzleRepository } from "@xonava/adapters/drizzle-d1"
import { createFakeD1, type FakeD1 } from "../../__tests__/support/fakeD1"
import { assertD1ParameterLimit, d1SetParameterCount } from "../d1StatementParams"

const widgets = sqliteTable("widgets", { id: text("id").primaryKey(), name: text("name"), version: integer("version").notNull() })
const entity = { name: "Widget", primaryKey: "id", versionField: "version", fields: { id: { type: "string" }, name: { type: "string" }, version: { type: "number" } } } as never

/** A filter that binds exactly `count` parameters. */
const binding = (count: number): PredicateNode => Predicate.and(...Array.from({ length: Math.ceil(count / 10) }, (_, group) =>
  Predicate.in("name", Array.from({ length: Math.min(10, count - group * 10) }, (_, index) => `v${group}-${index}`))))

let d1: FakeD1
let repository: Record<string, (...args: unknown[]) => Promise<any>>
beforeEach(async () => {
  d1 = createFakeD1()
  await d1.exec("CREATE TABLE widgets (id TEXT PRIMARY KEY, name TEXT, version INTEGER NOT NULL)")
  repository = createDrizzleRepository({ db: createDrizzleD1Adapter(drizzle(d1 as never) as never).repository as never, table: widgets, entity, columnMap: { id: widgets.id, name: widgets.name, version: widgets.version }, maxOffset: 1000 }) as never
})

describe("D1 repository bound parameter limit", () => {
  const page = (filter: PredicateNode, page = 1, extra: object = {}) => repository.findMany!({ filter, pagination: { kind: "offset", page, pageSize: 10, ...extra } })
  const concurrency = { optimisticConcurrency: { expectedVersion: 1 } }

  it("counts the limit, and the offset only when it is bound", async () => {
    await expect(page(binding(99))).resolves.toMatchObject({ rows: [] })
    await expect(page(binding(100))).rejects.toThrow(/Listing rows needs 101 .* Fix:/)
    await expect(page(binding(98), 2)).resolves.toBeDefined()
    await expect(page(binding(99), 2)).rejects.toBeInstanceOf(ValidationError)
  })

  it("applies to every read and write built from a predicate", async () => {
    await expect(repository.findOneWhere!(binding(99))).resolves.toBeNull()
    await expect(repository.findOneWhere!(binding(100))).rejects.toThrow(/Reading one row/)
    await expect(repository.countUpTo!(binding(99), 5)).resolves.toBe(0)
    await expect(repository.countUpTo!(binding(100), 5)).rejects.toThrow(/Counting rows/)
    await expect(repository.deleteWhere!(binding(99), concurrency)).rejects.toThrow(/not found/)
    await expect(repository.deleteWhere!(binding(100), concurrency)).rejects.toThrow(/Deleting rows/)
    // The set value, the filter and the expected version with its ceiling.
    await expect(repository.updateOneWhereReturning!(Predicate.and(binding(97), Predicate.eq("id", "w")), { name: "n" }, concurrency)).rejects.toThrow(/Updating a row needs 101/)
    await expect(repository.updateOneWhere!(binding(100), { name: "n" }, concurrency)).rejects.toThrow(/Matching rows/)
  })

  it("applies to the update statement after the match", async () => {
    await d1.exec("INSERT INTO widgets VALUES ('w', 'x', 1)")
    await expect(repository.updateOneWhere!(Predicate.not(binding(96)), { name: "m" }, concurrency)).resolves.toEqual({ updatedCount: 1 })
    await d1.exec("UPDATE widgets SET version = 1")
    await expect(repository.updateOneWhere!(Predicate.not(binding(97)), { name: "n" }, concurrency)).rejects.toThrow(/Updating a row needs 101/)
  })

  it("counts SQL parts and numbers, ignores the rest, and counts only bound set values", () => {
    expect(() => assertD1ParameterLimit("X", undefined, {}, 100)).not.toThrow()
    expect(() => assertD1ParameterLimit("X", sql`${1}`, 100)).toThrow(ValidationError)
    expect(d1SetParameterCount({ a: 1, b: null, c: undefined, d: sql`d + 1` })).toBe(2)
  })
})
