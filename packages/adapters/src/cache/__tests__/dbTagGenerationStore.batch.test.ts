import { describe, expect, it } from "vitest"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core"
import type { SQL } from "drizzle-orm"
import { createDbTagGenerationStore, type AnyDrizzleDatabase } from "../dbTagGenerationStore"

const table = sqliteTable("tag_generations", { tag: text("tag").primaryKey(), generation: integer("generation").notNull() })

function db(rows: unknown[], capture: { where?: SQL; selects: number } = { selects: 0 }): AnyDrizzleDatabase {
  return {
    select: () => { capture.selects++; return { from: () => ({ where: (where: SQL) => { capture.where = where; return Promise.resolve(rows) } }) } },
  } as unknown as AnyDrizzleDatabase
}

describe("DbTagGenerationStore.getTagGenerations", () => {
  it("reads every tag in one statement with one bound parameter per tag", async () => {
    const capture: { where?: SQL; selects: number } = { selects: 0 }
    const store = createDbTagGenerationStore({ db: db([{ tag: "a", generation: 2 }, { tag: "b", generation: 5 }], capture), table })
    await expect(store.getTagGenerations!(["a", "b", "c"])).resolves.toEqual(["2", "5", "0"])
    expect(capture.selects).toBe(1)
    const query = new SQLiteSyncDialect().sqlToQuery(capture.where as SQL)
    expect(query.sql).toBe("tag IN (?, ?, ?)")
    expect(query.params).toEqual(["a", "b", "c"])
  })

  it("answers in request order whatever order the rows come back in", async () => {
    const store = createDbTagGenerationStore({ db: db([{ tag: "b", generation: 5 }, { tag: "a", generation: 2 }]), table })
    await expect(store.getTagGenerations!(["a", "b"])).resolves.toEqual(["2", "5"])
    await expect(store.getTagGenerations!(["b", "a"])).resolves.toEqual(["5", "2"])
  })

  it("asks a repeated tag once and answers it each time it was requested", async () => {
    const capture: { where?: SQL; selects: number } = { selects: 0 }
    const store = createDbTagGenerationStore({ db: db([{ tag: "a", generation: 4 }], capture), table })
    await expect(store.getTagGenerations!(["a", "a"])).resolves.toEqual(["4", "4"])
    expect(new SQLiteSyncDialect().sqlToQuery(capture.where as SQL).params).toEqual(["a"])
  })

  it("issues no statement for no tags", async () => {
    const capture: { where?: SQL; selects: number } = { selects: 0 }
    const store = createDbTagGenerationStore({ db: db([], capture), table })
    await expect(store.getTagGenerations!([])).resolves.toEqual([])
    expect(capture.selects).toBe(0)
  })

  it.each([["a string", "5"], ["null", null], ["undefined", undefined], ["a bigint", 5n]])("treats a non-numeric stored generation (%s) as 0", async (_label, generation) => {
    const store = createDbTagGenerationStore({ db: db([{ tag: "a", generation }]), table })
    await expect(store.getTagGenerations!(["a"])).resolves.toEqual(["0"])
  })

  it("ignores a row whose tag is not a string and a row for a tag nobody asked for", async () => {
    const store = createDbTagGenerationStore({ db: db([{ tag: 7, generation: 3 }, { tag: "z", generation: 9 }, { tag: "a", generation: 1 }]), table })
    await expect(store.getTagGenerations!(["a", "7"])).resolves.toEqual(["1", "0"])
  })

  it("keeps a stored zero generation as 0 and tags that differ only by case or whitespace apart", async () => {
    const store = createDbTagGenerationStore({ db: db([{ tag: "A", generation: 6 }, { tag: "a ", generation: 0 }]), table })
    await expect(store.getTagGenerations!(["a", "A", "a "])).resolves.toEqual(["0", "6", "0"])
  })
})
