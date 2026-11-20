import { describe, expect, it } from "vitest"
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { ValidationError } from "@xonava/core/domain"
import { createDrizzleMySqlRepository } from "../drizzleRepository"

const widgets = mysqlTable("widgets", { id: varchar("id", { length: 36 }).primaryKey(), name: varchar("name", { length: 64 }).notNull(), score: int("score"), version: int("version").notNull() })
const columnMap = { id: widgets.id, name: widgets.name, score: widgets.score, version: widgets.version }
const entity = { name: "widget", primaryKey: "id", versionField: "version", fields: {} }

/** A select builder that records the arguments passed to db.select() and resolves to the given rows. */
function recordingDb(rows: unknown[]) {
  const selects: { fields: unknown; hasFields: boolean }[] = []
  const db = {
    select: (...args: unknown[]) => {
      selects.push({ fields: args[0], hasFields: args.length > 0 })
      const builder: Record<string, unknown> = {
        from: () => builder,
        where: () => builder,
        orderBy: () => builder,
        limit: () => builder,
        offset: () => builder,
        then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject),
      }
      return builder
    },
  }
  const repo = createDrizzleMySqlRepository({ db: db as never, table: widgets as never, entity: entity as never, columnMap: columnMap as never })
  return { repo, selects }
}

describe("MySQL findMany projection", () => {
  it("selects exactly the projected columns, mapped through the column map", async () => {
    const { repo, selects } = recordingDb([{ id: "w1", name: "alpha" }])
    const result = await repo.findMany!({ projection: { fields: ["name", "id"] } })
    expect(selects).toHaveLength(1)
    expect(Object.keys(selects[0]!.fields as object)).toEqual(["name", "id"])
    expect((selects[0]!.fields as Record<string, unknown>).name).toBe(widgets.name)
    expect((selects[0]!.fields as Record<string, unknown>).id).toBe(widgets.id)
    expect(result.rows).toEqual([{ id: "w1", name: "alpha" }])
  })

  it("selects every column when no projection is requested", async () => {
    const { repo, selects } = recordingDb([])
    await repo.findMany!({})
    expect(selects[0]!.hasFields).toBe(false)
  })

  it("rejects a projected field that has no column mapping with a ValidationError", async () => {
    const { repo, selects } = recordingDb([])
    await expect(repo.findMany!({ projection: { fields: ["id", "missing"] } as never })).rejects.toThrow(new ValidationError('Unknown projection field: "missing"'))
    expect(selects).toEqual([])
  })
})
