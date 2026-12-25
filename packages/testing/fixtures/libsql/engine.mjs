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

/**
 * The database shape under test, with the two things the suites do that an application does on a client: DDL through `exec` goes to
 * `executeMultiple`, and `EXPLAIN` runs on a client of its own that is then closed, because
 * the adapter refuses to write after one.
 */
function openBinding(file) {
  const connect = () => createClient({ url: `file:${file}`, timeout: BUSY_TIMEOUT_MS })
  const client = connect()
  const database = createLibsqlDatabase(client)
  /** `prepare` for an EXPLAIN: a client is opened for the one call and closed after it. */
  const explained = (sql, values = []) => ({
    bind: (...bound) => explained(sql, bound),
    all: async () => {
      const own = connect()
      try { return await createLibsqlDatabase(own).prepare(sql).bind(...values).all() } finally { own.close() }
    },
  })
  return {
    close: () => client.close(),
    binding: {
      ...database,
      prepare: (sql) => (/^\s*EXPLAIN\b/i.test(sql) ? explained(sql) : database.prepare(sql)),
      exec: async (sql) => { await client.executeMultiple(sql) },
    },
  }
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
    for (const { close } of this.#open.values()) close()
    this.#open.clear()
    if (this.#temporary) rmSync(this.#directory, { recursive: true, force: true })
  }
}
