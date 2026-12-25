// Runs the D1 suites on libSQL. With FRAMEWORK_SQLITE_ENGINE=libsql the vitest configs resolve "miniflare" to this module, and the
// crash workers do the same through registerEngine.mjs, so every suite runs unchanged: a D1 binding of the "Miniflare" it opens is a
// libSQL client on a local database file, behind createLibsqlDatabase.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@libsql/client"
import { createLibsqlDatabase } from "@xonava/adapters/libsql"

export const convertV4MiniflareOptions = (options) => options

/** Another process or client may hold the file: wait for it as a deployment would, instead of failing at once. */
const BUSY_TIMEOUT_MS = 5_000

/** The database shape under test, plus the `exec` the fixtures use for DDL. The adapter refuses `exec`, so it goes to the client. */
function openBinding(file) {
  const client = createClient({ url: `file:${file}`, timeout: BUSY_TIMEOUT_MS })
  const database = createLibsqlDatabase(client)
  return { client, binding: { ...database, exec: async (sql) => { await client.executeMultiple(sql) } } }
}

export class Miniflare {
  #directory
  #temporary
  #names
  #open = new Map()

  constructor(options) {
    if (options.d1Databases === undefined) throw new Error("The libSQL engine only stands in for D1 databases")
    this.#names = options.d1Databases
    this.#temporary = options.resourcePersistencePath === undefined
    this.#directory = options.resourcePersistencePath ?? mkdtempSync(join(tmpdir(), "framework-libsql-"))
    mkdirSync(this.#directory, { recursive: true })
  }

  /** The binding without a transport in between, so the errors a store sees are the ones the client throws. */
  directBinding(name) {
    const known = this.#open.get(name)
    if (known !== undefined) return known.binding
    const id = this.#names[name]
    if (id === undefined) throw new Error(`no database binding ${name}`)
    const opened = openBinding(join(this.#directory, `${id}.db`))
    this.#open.set(name, opened)
    return opened.binding
  }

  async getD1Database(name) { return this.directBinding(name) }

  async dispose() {
    for (const { client } of this.#open.values()) client.close()
    this.#open.clear()
    if (this.#temporary) rmSync(this.#directory, { recursive: true, force: true })
  }
}
