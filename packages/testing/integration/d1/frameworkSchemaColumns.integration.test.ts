import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { afterAll, beforeAll, describe } from "vitest"
import { createD1FrameworkSchemaCheck, createD1SchemaGuard } from "@xonava/adapters/drizzle-d1"
import { applyShippedD1Migrations } from "./frameworkMigrations.js"
import { defineFrameworkSchemaColumnsScenarios, SCHEMA_DAMAGES, type SchemaDamage } from "../shared/frameworkSchemaColumns.js"

type D1 = Awaited<ReturnType<Miniflare["getD1Database"]>>
const bindingFor = (damage: SchemaDamage | undefined) => (damage === undefined ? "INTACT" : damage.toUpperCase())

// SQLite cannot change a column in place, so each damage rebuilds `tag_generations` (tag TEXT PRIMARY KEY, generation INTEGER NOT NULL).
const rebuilt = (definition: string) => `DROP TABLE tag_generations; CREATE TABLE tag_generations (${definition});`
const DAMAGE: Record<SchemaDamage, string> = {
  droppedColumn: "ALTER TABLE schedules DROP COLUMN last_error",
  alteredType: rebuilt("tag TEXT PRIMARY KEY, generation TEXT NOT NULL"),
  alteredNullability: rebuilt("tag TEXT PRIMARY KEY, generation INTEGER"),
  droppedPrimaryKey: rebuilt("tag TEXT, generation INTEGER NOT NULL"),
  droppedTable: "DROP TABLE tag_generations",
}

describe("D1: the opt-in column comparison against the shipped Drizzle schema", () => {
  const bindings = [undefined, ...SCHEMA_DAMAGES].map(bindingFor)
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default { fetch() { return new Response(null) } }", compatibilityDate: "2025-09-01", d1Databases: Object.fromEntries(bindings.map((binding) => [binding, `columns-${binding.toLowerCase()}`])) }))
  const databases = new Map<string, D1>()
  const database = (damage: SchemaDamage | undefined): D1 => databases.get(bindingFor(damage))!
  beforeAll(async () => {
    for (const binding of bindings) {
      const db = await mf.getD1Database(binding)
      databases.set(binding, db)
      await applyShippedD1Migrations(db)
    }
    for (const damage of SCHEMA_DAMAGES) {
      for (const statement of DAMAGE[damage].split(";").map((part) => part.trim()).filter(Boolean)) await database(damage).exec(statement)
    }
  })
  afterAll(async () => { await mf.dispose() })

  defineFrameworkSchemaColumnsScenarios({
    database: "D1",
    check: (damage, columns, datasourceKey) => createD1FrameworkSchemaCheck(database(damage), { columns, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    guard: (damage, columns, datasourceKey) => createD1SchemaGuard(database(damage), { columns, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    differences: {
      droppedColumn: "missing columns: schedules.last_error",
      alteredType: "column types differ: tag_generations.generation",
      alteredNullability: "column nullability differs: tag_generations.generation",
      droppedPrimaryKey: "primary keys differ: tag_generations",
      droppedTable: "missing tables: tag_generations",
    },
  })
})
