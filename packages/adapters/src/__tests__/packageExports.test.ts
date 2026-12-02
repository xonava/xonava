import manifest from "../../package.json"
import { describe, expect, it } from "vitest"
import * as drizzleD1 from "../drizzle-d1"
import * as drizzlePg from "../drizzle-pg"
import * as drizzleMySql from "../drizzle-mysql"
import * as pgSchema from "../drizzle-pg/schema"
import * as mysqlSchema from "../drizzle-mysql/schema"
import * as d1Schema from "../drizzle-d1/schema"
import * as root from "../index"
import * as fastify from "../fastify"
import * as hono from "../hono"
import * as fetchAdapter from "../fetch"
import * as next from "../next"
import * as express from "../express"
import * as client from "../client"
import path from "node:path"
import { access, readFile } from "node:fs/promises"

describe("packages/adapters package exports", () => {
  async function localImportGraph(entry: string): Promise<string[]> {
    const visited = new Set<string>()
    const imports: string[] = []
    const visit = async (file: string): Promise<void> => {
      if (visited.has(file)) return
      visited.add(file)
      const source = await readFile(file, 'utf8')
      const matches = source.matchAll(/(?:from\s*|import\s*\()\s*["']([^"']+)["']/g)
      for (const match of matches) {
        const specifier = match[1]!
        imports.push(specifier)
        if (!specifier.startsWith('.')) continue
        const candidate = path.resolve(path.dirname(file), specifier)
        if (path.extname(candidate)) await visit(candidate.endsWith('.js') ? `${candidate.slice(0, -3)}.ts` : candidate)
        else {
          const moduleFile = `${candidate}.ts`
          let moduleExists = true
          try { await access(moduleFile) }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; moduleExists = false }
          await visit(moduleExists ? moduleFile : path.join(candidate, 'index.ts'))
        }
      }
    }
    await visit(entry)
    return imports
  }

  it.each([
    ['fastify', fastify, ['createFastifyHandler', 'fastifyCrudPlugin']],
    ['hono', hono, ['createHonoHandler', 'createHonoCrudApp']],
    ['express', express, ['createExpressHandler', 'createExpressCrudRouter']],
  ] as const)('exports the optional %s HTTP adapter independently', (name, api, symbols) => {
    expect(manifest.exports[`./${name}`]).toEqual({ types: `./dist/${name}/index.d.ts`, default: `./dist/${name}/index.js` })
    expect(manifest.peerDependenciesMeta[name].optional).toBe(true)
    for (const symbol of symbols) {
      expect(typeof (api as Record<string, unknown>)[symbol]).toBe('function')
      expect(root).not.toHaveProperty(symbol)
    }
  })

  it.each([
    ['fetch', fetchAdapter, ['createFetchHandler', 'createFetchCrudRouter']],
    ['next', next, ['createNextRouteHandler', 'createNextCrudRoutes']],
  ] as const)('exports the dependency-free %s HTTP binding with no peer dependency', (name, api, symbols) => {
    expect(manifest.exports[`./${name}`]).toEqual({ types: `./dist/${name}/index.d.ts`, default: `./dist/${name}/index.js` })
    expect(manifest.peerDependenciesMeta).not.toHaveProperty(name)
    for (const symbol of symbols) {
      expect(typeof (api as Record<string, unknown>)[symbol]).toBe('function')
      expect(root).not.toHaveProperty(symbol)
    }
  })

  it.each(['hono', 'fetch', 'next'])('keeps the %s adapter import graph free of Node and unrelated frameworks', async name => {
    const imports = await localImportGraph(path.resolve(process.cwd(), `src/${name}/index.ts`))
    expect(imports.some(specifier => specifier.startsWith('node:') || specifier === 'express' || specifier === 'fastify' || specifier === 'next' || (name !== 'hono' && specifier === 'hono'))).toBe(false)
  })

  it('keeps optional frameworks outside the generic HTTP import graph', async () => {
    const imports = await localImportGraph(path.resolve(process.cwd(), 'src/http/index.ts'))
    expect(imports.some(name => name === 'express' || name === 'fastify' || name === 'hono')).toBe(false)
  })

  it("keeps internal HTTP helpers out of the public package surface", () => {
    const exports = manifest.exports as Record<string, unknown>
    expect(exports["./http/filterInterop"]).toBeUndefined()
    expect(exports["./http/createTenantFrameworkWriteHandler"]).toBeUndefined()
  })

  it("exports the dependency-free typed client from its own subpath", () => {
    expect(manifest.exports["./client"]).toEqual({ types: "./dist/client/index.d.ts", default: "./dist/client/index.js" })
    expect(manifest.peerDependenciesMeta).not.toHaveProperty("client")
    for (const symbol of ["createCrudClient", "describeCrudClient", "serializeListQuery", "CrudClientMisuseError", "CrudClientTransportError"] as const) expect(typeof client[symbol]).toBe("function")
  })

  it("exports the generic HTTP surface", () => {
    expect(manifest.exports["./http"]).toEqual({
      types: "./dist/http/index.d.ts",
      default: "./dist/http/index.js",
    })
  })

  it("does not flatten adapter internals into the package root", async () => {
    const publicRoot = root as unknown as Record<string, unknown>
    expect(typeof publicRoot.CRUD).toBe("function")
    expect(publicRoot).not.toHaveProperty("createDrizzleRepository")
    expect(publicRoot).not.toHaveProperty("DrizzlePredicateCompiler")
    expect(publicRoot).not.toHaveProperty("InMemoryCacheAdapter")
  })

  it("does not export the Drizzle predicate compiler implementation", () => {
    expect(drizzleD1).not.toHaveProperty("DrizzlePredicateCompiler")
    expect(drizzlePg).not.toHaveProperty("DrizzlePredicateCompiler")
    expect(drizzleMySql).not.toHaveProperty("DrizzlePredicateCompiler")
  })

  it("exports the explicit MySQL adapter surface",()=>{expect(manifest.exports["./drizzle-mysql"]).toEqual({types:"./dist/drizzle-mysql/index.d.ts",default:"./dist/drizzle-mysql/index.js"});for(const symbol of ["createDrizzleMySqlPersistenceProvider","createDrizzleMySqlIdempotencyStore","createDrizzleMySqlAuditSinkFactory","createDrizzleMySqlOutboxSinkFactory","createMySqlInboxStore","createMySqlOutboxStore","createMySqlLeaseStore","createMySqlTagGenerationStore","DrizzleMySqlJobStore","DrizzleMySqlJobProgressStore","DrizzleMySqlScheduleStore","DrizzleMySqlWorkflowStore"] as const)expect(typeof drizzleMySql[symbol]).toBe("function");expect("DrizzlePredicateCompiler" in drizzleMySql).toBe(false)})

  it.each([
    ["drizzle-pg", pgSchema, drizzlePg, "createPgFrameworkSchema", "assertPgFrameworkSchemaVersion", "createPgFrameworkSchemaCheck"],
    ["drizzle-mysql", mysqlSchema, drizzleMySql, "createMySqlFrameworkSchema", "assertMySqlFrameworkSchemaVersion", "createMySqlFrameworkSchemaCheck"],
    ["drizzle-d1", d1Schema, drizzleD1, "createD1FrameworkSchema", "assertD1FrameworkSchemaVersion", "createD1FrameworkSchemaCheck"],
  ] as const)("exports the %s framework schema from its own subpath and the schema version check from the adapter", async (name, schema, adapter, factory, assertion, check) => {
    expect(manifest.exports[`./${name}/schema`]).toEqual({ types: `./dist/${name}/schema/index.d.ts`, default: `./dist/${name}/schema/index.js` })
    expect(typeof (schema as Record<string, unknown>)[factory]).toBe("function")
    expect((schema as Record<string, unknown>).xonavaSchemaVersion).toBeDefined()
    expect(schema).not.toHaveProperty(assertion)
    expect(typeof (adapter as Record<string, unknown>)[assertion]).toBe("function")
    expect(typeof (adapter as Record<string, unknown>)[check]).toBe("function")
    expect(adapter).not.toHaveProperty(factory)
    // The schema entry point only needs drizzle-orm and core: no database driver, so a drizzle-kit config can import it anywhere.
    const imports = await localImportGraph(path.resolve(process.cwd(), `src/${name}/schema/index.ts`))
    expect(imports).toContain("drizzle-orm")
    expect(imports.some(specifier => specifier === "pg" || specifier === "mysql2" || specifier.startsWith("mysql2/") || specifier.startsWith("node:"))).toBe(false)
  })
})
