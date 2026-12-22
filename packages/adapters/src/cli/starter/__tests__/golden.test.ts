// The generated entity (module, migration, test), its wiring notes and the README are compared byte for byte with the copies in golden/.
// A change to any of them is a change to what users receive: update the golden file in the same commit, and read the diff.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { planEntity } from "../entity"
import { projectReadme } from "../init"
import { parseFieldSpecs } from "../names"

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), "golden")
const golden = (database: string, path: string) => readFileSync(join(GOLDEN, database, `${path}.txt`), "utf8")
const FIELDS = ["title:string", "paid:boolean", "amountCents:integer"]
const MIGRATIONS = [{ file: "0001_tasks.sql", sql: "CREATE TABLE IF NOT EXISTS tasks (id text);" }]

describe("generated text is the reviewed text", () => {
  for (const database of ["pg", "mysql", "d1"] as const) {
    it(`${database}: the entity, migration and test match the golden files`, () => {
      const plan = planEntity({ database, name: "invoices", fields: parseFieldSpecs(FIELDS), migrations: MIGRATIONS })
      for (const file of plan.files) expect(file.content, file.path).toBe(golden(database, file.path))
      expect(`${plan.wiring.join("\n")}\n`).toBe(readFileSync(join(GOLDEN, database, "wiring.txt"), "utf8"))
    })

    it(`${database}: the README matches its golden file`, () => {
      expect(projectReadme(database, "shop")).toBe(readFileSync(join(GOLDEN, database, "README.md.txt"), "utf8"))
    })
  }
})
