import { beforeEach, describe, expect, it, vi } from "vitest"

const sources = vi.hoisted(() => ({ byId: new Map<string, string>() }))
vi.mock("../sources", async (importOriginal) => ({ ...(await importOriginal<typeof import("../sources")>()), readShippedMigration: (_dialect: string, id: string) => sources.byId.get(id) ?? "" }))
import { frameworkIndexNames } from "../frameworkIndexes"
import { D1_FRAMEWORK_MIGRATIONS } from "../../drizzle-d1/schema/frameworkSchema"
import { MYSQL_FRAMEWORK_MIGRATIONS } from "../../drizzle-mysql/schema/frameworkSchema"
import { PG_FRAMEWORK_MIGRATIONS } from "../../drizzle-pg/schema/frameworkSchema"

describe("framework index names from migration text", () => {
  beforeEach(() => { sources.byId.clear() })
  it("reads every way a migration names an index, in order, and ignores comment lines", () => {
    const [first, second] = PG_FRAMEWORK_MIGRATIONS
    sources.byId.set(first!, [
      "-- CREATE INDEX commented_idx ON t (a);",
      "CREATE INDEX IF NOT EXISTS plain_idx ON s.t (a);", 'create unique index "Quoted_Idx" on t (a);', "CREATE INDEX CONCURRENTLY IF NOT EXISTS conc_idx ON t (a);", "CREATE INDEX `tick_idx` ON t (a);",
      "ALTER TABLE t ADD KEY add_key_idx (a), ADD UNIQUE INDEX add_idx_idx (b);",
      "CREATE TABLE u (\n  id int,\n  KEY inline_key (a),\n  UNIQUE KEY inline_unique (b),\n  INDEX inline_index (c),\n  PRIMARY KEY (id)\n);",
      "CREATE INDEX will_drop_idx ON t (a);", "CREATE INDEX will_drop_key ON t (a);", "CREATE INDEX will_drop_plain ON t (a);",
    ].join("\n"))
    sources.byId.set(second!, ["DROP INDEX IF EXISTS app.will_drop_idx;", "ALTER TABLE t DROP KEY will_drop_key;", "DROP INDEX CONCURRENTLY will_drop_plain;", "CREATE INDEX later_idx ON t (a);", "DROP INDEX never_existed;"].join("\n"))
    const names = frameworkIndexNames("postgres")
    expect([...names.keys()].sort()).toEqual(["add_idx_idx", "add_key_idx", "conc_idx", "inline_index", "inline_key", "inline_unique", "later_idx", "plain_idx", "quoted_idx", "tick_idx"])
    expect(names.get("plain_idx")).toBe(first)
    expect(names.get("later_idx")).toBe(second)
  })
  it("a later creation of a dropped name brings it back, and lower-cases every name", () => {
    const [first, second, third] = MYSQL_FRAMEWORK_MIGRATIONS
    sources.byId.set(first!, "CREATE INDEX Abc_Idx ON t (a);"); sources.byId.set(second!, "DROP INDEX abc_idx ON t;"); sources.byId.set(third!, "ALTER TABLE t ADD KEY ABC_IDX (a);")
    expect([...frameworkIndexNames("mysql")]).toEqual([["abc_idx", third]])
    sources.byId.set(third!, "")
    expect(frameworkIndexNames("mysql").size).toBe(0)
  })
  it("reads the migration list of each dialect", () => {
    for (const [dialect, list, name] of [["d1", D1_FRAMEWORK_MIGRATIONS, "d1_idx"], ["mysql", MYSQL_FRAMEWORK_MIGRATIONS, "my_idx"], ["postgres", PG_FRAMEWORK_MIGRATIONS, "pg_idx"]] as const) {
      sources.byId.clear(); sources.byId.set(list[list.length - 1]!, `CREATE INDEX ${name} ON t (a);`)
      expect([...frameworkIndexNames(dialect).keys()], dialect).toEqual([name])
    }
  })
})
