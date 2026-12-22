import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { parseCommandLine, runCli, UsageError } from "../../index"
import { parseScaffoldCommand } from "../command"
import { planEntity, tablesCreatedBy } from "../entity"
import { checkTargets, safeRelativePath } from "../files"
import { planProject, PROJECT_MARKER } from "../init"
import { parseFieldSpec, parseFieldSpecs, validateEntityName, validateProjectName } from "../names"
import { STARTER_TEMPLATES } from "../templates.generated"
import { ownVersion, runScaffold } from "../scaffold"
import { EXIT } from "../../exitCodes"

const VERSION = "9.9.9"
let work: string

beforeEach(async () => { work = await mkdtemp(join(tmpdir(), "xonava-scaffold-")) })
afterEach(async () => { await rm(work, { recursive: true, force: true }) })

async function cli(argv: string[], cwd = work) {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(argv, { stdout: (t) => out.push(t), stderr: (t) => err.push(t), loadConfig: async () => { throw new Error("no config") }, signal: new AbortController().signal, env: {}, cwd })
  return { code, out: out.join(""), err: err.join("") }
}

async function listFiles(root: string, prefix = ""): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true }).catch(() => [])) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) found.push(...(await listFiles(root, path)))
    else found.push(path)
  }
  return found.sort()
}

describe("names and fields", () => {
  it("accepts snake_case entity names and refuses SQL words, framework tables and bad shapes", () => {
    expect(validateEntityName("invoices")).toBe("invoices")
    expect(validateEntityName("order_items")).toBe("order_items")
    for (const bad of ["select", "table", "Invoices", "1st", "x-y", "../evil", "xonava_jobs", "", "a".repeat(41)]) {
      expect(() => validateEntityName(bad), bad).toThrow(UsageError)
    }
  })

  it("parses camelCase fields into snake_case columns and refuses what would break the schema", () => {
    expect(parseFieldSpec("dueDate:integer", new Set())).toEqual({ name: "dueDate", column: "due_date", type: "integer" })
    const bad = ["title", "title:float", "Title:string", "tenantId:string", "id:string", "version:integer", "order:string", "class:string", "../x:string", "a_b:string", "delete:boolean"]
    for (const text of bad) expect(() => parseFieldSpec(text, new Set()), text).toThrow(UsageError)
    expect(() => parseFieldSpecs(["title:string", "title:boolean"])).toThrow(/given twice/)
    expect(() => parseFieldSpecs([])).toThrow(/at least one field/)
  })

  it("refuses project names that are not package names", () => {
    expect(validateProjectName("my-app")).toBe("my-app")
    for (const bad of ["My App", "../x", "-app", ""]) expect(() => validateProjectName(bad), bad).toThrow(UsageError)
  })
})

describe("command line", () => {
  it("parses init with its defaults and flags", () => {
    expect(parseScaffoldCommand(["init", "shop"])).toEqual({ kind: "init", dir: "shop", database: "pg", dryRun: false, json: false })
    expect(parseScaffoldCommand(["init", "shop", "--database", "mysql", "--dry-run", "--json"])).toMatchObject({ database: "mysql", dryRun: true, json: true })
    expect(() => parseScaffoldCommand(["init", "shop", "--database", "oracle"])).toThrow(UsageError)
    expect(() => parseScaffoldCommand(["init"])).toThrow(UsageError)
    expect(() => parseScaffoldCommand(["init", "shop", "--field", "a:string"])).toThrow(UsageError)
  })

  it("parses generate entity with repeated fields", () => {
    expect(parseScaffoldCommand(["generate", "entity", "invoices", "--field", "title:string", "--field", "paid:boolean", "--dir", "shop"])).toMatchObject({
      kind: "entity", name: "invoices", dir: "shop", fields: [{ name: "title", type: "string" }, { name: "paid", type: "boolean" }],
    })
    expect(() => parseScaffoldCommand(["generate", "invoices", "--field", "a:string"])).toThrow(UsageError)
    expect(() => parseScaffoldCommand(["generate", "entity", "invoices", "--database", "pg", "--field", "a:string"])).toThrow(UsageError)
  })

  it("routes init and generate through runCli and prints their usage", async () => {
    expect(parseCommandLine(["init", "--help"])).toMatchObject({ kind: "help" })
    expect(parseCommandLine(["init", "x"])).toMatchObject({ kind: "scaffold" })
    const usage = await cli(["generate", "--help"])
    expect(usage.code).toBe(EXIT.ok)
    expect(usage.out).toContain("xonava generate entity")
  })
})

describe("init", () => {
  for (const database of ["pg", "mysql", "d1"] as const) {
    it(`writes a project for ${database} that carries the examples' files, the installed version and placeholders only`, async () => {
      const dir = join(work, "shop")
      const result = await cli(["init", dir, "--database", database])
      expect(result.code, result.err).toBe(EXIT.ok)
      const files = await listFiles(dir)
      for (const path of Object.keys(STARTER_TEMPLATES[database].files)) expect(files).toContain(path)
      expect(files).toEqual(expect.arrayContaining(["README.md", "package.json", ".env.example", ".gitignore", PROJECT_MARKER]))
      const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { name: string; dependencies: Record<string, string>; devDependencies?: Record<string, string> }
      expect(manifest.name).toBe("shop")
      expect(manifest.dependencies["@xonava/adapters"]).toBe(`^${ownVersion()}`)
      expect(JSON.stringify(manifest)).not.toContain('"*"')
      const env = await readFile(join(dir, ".env.example"), "utf8")
      expect(env).not.toMatch(/[A-Za-z0-9]{24,}/)
      expect(JSON.parse(await readFile(join(dir, PROJECT_MARKER), "utf8"))).toMatchObject({ database })
    })
  }

  it("takes the versions of @xonava packages from the version it is given, not from the examples", () => {
    const files = planProject("pg", "shop", VERSION)
    const pkg = JSON.parse(files.find((file) => file.path === "package.json")!.content) as { dependencies: Record<string, string> }
    expect(pkg.dependencies["@xonava/adapters"]).toBe(`^${VERSION}`)
    expect(pkg.dependencies["@xonava/core"]).toBe(`^${VERSION}`)
    expect(pkg.dependencies.hono).toBe((STARTER_TEMPLATES.pg.manifest.dependencies as Record<string, string>).hono)
  })

  it("dry-run lists the files and writes nothing", async () => {
    const dir = join(work, "shop")
    const result = await cli(["init", dir, "--dry-run"])
    expect(result.code).toBe(EXIT.ok)
    expect(result.out + result.err).toContain("Would write")
    await expect(readdir(dir)).rejects.toThrow()
  })

  it("refuses an existing file, lists every conflict and writes nothing", async () => {
    const dir = join(work, "shop")
    await mkdir(join(dir, "src"), { recursive: true })
    await writeFile(join(dir, "src", "app.ts"), "mine\n")
    await writeFile(join(dir, "README.md"), "mine\n")
    const result = await cli(["init", dir])
    expect(result.code).toBe(EXIT.notApplied)
    expect(result.err).toContain("src/app.ts")
    expect(result.err).toContain("README.md")
    expect(await readFile(join(dir, "src", "app.ts"), "utf8")).toBe("mine\n")
    expect(await listFiles(dir)).toEqual(["README.md", "src/app.ts"])
  })

  it("refuses a directory that passes through a symbolic link, and writes nothing outside it", async () => {
    const outside = join(work, "outside")
    await mkdir(outside)
    const dir = join(work, "shop")
    await mkdir(dir)
    await symlink(outside, join(dir, "src"), "dir")
    const result = await cli(["init", dir])
    expect(result.code).toBe(EXIT.notApplied)
    expect(result.err).toMatch(/symbolic link/)
    expect(await listFiles(outside)).toEqual([])
  })

  it("refuses a target that is itself a symbolic link", async () => {
    const real = join(work, "real")
    await mkdir(real)
    await symlink(real, join(work, "link"), "dir")
    const result = await cli(["init", join(work, "link")])
    expect(result.code).toBe(EXIT.notApplied)
    expect(result.err).toMatch(/symbolic link/)
    expect(await listFiles(real)).toEqual([])
  })

  it("refuses a project name that is not a package name, before anything is planned", async () => {
    const result = await cli(["init", join(work, "My Shop")])
    expect(result.code).toBe(EXIT.usage)
  })
})

describe("generate entity", () => {
  async function project(database: "pg" | "mysql" | "d1" = "pg"): Promise<string> {
    const dir = join(work, "shop")
    expect((await cli(["init", dir, "--database", database])).code).toBe(EXIT.ok)
    return dir
  }

  it("writes the module, the next migration and the test into an existing project", async () => {
    const dir = await project()
    const result = await cli(["generate", "entity", "invoices", "--field", "title:string", "--field", "paid:boolean", "--field", "amountCents:integer", "--dir", dir])
    expect(result.code, result.err).toBe(EXIT.ok)
    const module = await readFile(join(dir, "src", "invoices.ts"), "utf8")
    expect(module).toContain(`export const invoicesTable = pgTable("invoices"`)
    expect(module).toContain("amount_cents")
    expect(module).toContain("export const invoicesPolicies: AbacPolicy[] = []")
    const migration = await readFile(join(dir, "migrations", "0002_invoices.sql"), "utf8")
    expect(migration.trim().split("\n")).toHaveLength(2)
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS invoices")
    expect(await readFile(join(dir, "test", "invoices.test.ts"), "utf8")).toContain("denies every action by default")
    expect(result.out + result.err).toContain("Wire these by hand")
    expect(result.out + result.err).toContain("src/app.ts")
  })

  it("refuses to run outside a xonava project", async () => {
    const result = await cli(["generate", "entity", "invoices", "--field", "title:string", "--dir", work])
    expect(result.code).toBe(EXIT.usage)
    expect(result.err).toContain(PROJECT_MARKER)
  })

  it("refuses an entity whose file already exists, or whose table a migration already creates", async () => {
    const dir = await project()
    // `task` names the example's existing file; `tasks` names the table its migration creates.
    expect((await cli(["generate", "entity", "task", "--field", "title:string", "--dir", dir])).code).toBe(EXIT.notApplied)
    expect((await cli(["generate", "entity", "tasks", "--field", "title:string", "--dir", dir])).code).toBe(EXIT.usage)
    await writeFile(join(dir, "src", "invoices.ts"), "mine\n")
    const clash = await cli(["generate", "entity", "invoices", "--field", "title:string", "--dir", dir])
    expect(clash.code).toBe(EXIT.notApplied)
    expect(clash.err).toContain("src/invoices.ts")
    expect(await readFile(join(dir, "src", "invoices.ts"), "utf8")).toBe("mine\n")
    expect(await listFiles(dir, "migrations")).toEqual(["migrations/0001_tasks.sql"])
  })

  it("refuses to write through a symbolic link in the project, and leaves it alone", async () => {
    const dir = await project()
    const outside = join(work, "outside")
    await mkdir(outside)
    await rm(join(dir, "test"), { recursive: true })
    await symlink(outside, join(dir, "test"), "dir")
    const result = await cli(["generate", "entity", "invoices", "--field", "title:string", "--dir", dir])
    expect(result.code).toBe(EXIT.notApplied)
    expect(await listFiles(outside)).toEqual([])
    expect(await listFiles(dir, "migrations")).toEqual(["migrations/0001_tasks.sql"])
  })

  it("refuses a project marker that is a symbolic link", async () => {
    const dir = await project()
    const elsewhere = join(work, "marker.json")
    await writeFile(elsewhere, JSON.stringify({ database: "pg" }))
    await rm(join(dir, PROJECT_MARKER))
    await symlink(elsewhere, join(dir, PROJECT_MARKER))
    const result = await cli(["generate", "entity", "invoices", "--field", "title:string", "--dir", dir])
    expect(result.code).toBe(EXIT.usage)
  })

  it("dry-run lists the files and writes nothing", async () => {
    const dir = await project()
    const before = await listFiles(dir)
    const result = await cli(["generate", "entity", "invoices", "--field", "title:string", "--dir", dir, "--dry-run"])
    expect(result.code).toBe(EXIT.ok)
    expect(result.out).toContain("src/invoices.ts")
    expect(await listFiles(dir)).toEqual(before)
  })

  it("uses the project's own database for the table syntax", async () => {
    for (const database of ["mysql", "d1"] as const) {
      const dir = join(work, `shop-${database}`)
      await cli(["init", dir, "--database", database])
      const plan = await runScaffold({ kind: "entity", dir, name: "invoices", fields: parseFieldSpecs(["title:string", "done:boolean"]), dryRun: true, json: false }, work, VERSION)
      expect(plan.exitCode).toBe(EXIT.ok)
      const plannedTable = planEntity({ database, name: "invoices", fields: parseFieldSpecs(["title:string", "done:boolean"]), migrations: [] }).files.find((file) => file.path === "src/invoices.ts")!.content
      expect(plannedTable).toContain(database === "mysql" ? "mysqlTable" : "sqliteTable")
    }
  })
})

describe("safe paths and tables", () => {
  it("refuses paths that leave the target", () => {
    for (const bad of ["../x", "/etc/x", "a/../../x", "a\\b", "", "./x", "a//b"]) expect(safeRelativePath(bad), bad).toBeUndefined()
    expect(safeRelativePath("src/app.ts")).toBe("src/app.ts")
  })

  it("reads the tables migrations create, whatever their case", () => {
    expect([...tablesCreatedBy([{ file: "0001.sql", sql: "create table if not exists \"Invoices\" (id text);" }])]).toEqual(["invoices"])
  })

  it("checks a plan as a whole and reports every conflict in it", async () => {
    await writeFile(join(work, "a.txt"), "x")
    const check = await checkTargets(work, [{ path: "a.txt", content: "" }, { path: "b.txt", content: "" }])
    expect(check).toEqual({ conflicts: ["a.txt"], problems: [] })
  })
})

describe("planProject", () => {
  it("plans the same files the template holds, plus the project's own", () => {
    for (const database of ["pg", "mysql", "d1"] as const) {
      const paths = planProject(database, "shop", VERSION).map((file) => file.path)
      expect(paths).toEqual(expect.arrayContaining([...Object.keys(STARTER_TEMPLATES[database].files)]))
      expect(new Set(paths).size).toBe(paths.length)
    }
  })
})
