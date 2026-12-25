import path from "node:path"
import { pathToFileURL } from "node:url"

/**
 * The database the D1 suites run on: `d1` (Miniflare, the default) or `libsql` (a libSQL client on a local file, through
 * `@xonava/adapters/libsql`). The suites are the same files; only what "miniflare" resolves to differs.
 */
export const sqliteEngine = process.env.FRAMEWORK_SQLITE_ENGINE ?? "d1"
if (sqliteEngine !== "d1" && sqliteEngine !== "libsql") throw new Error(`FRAMEWORK_SQLITE_ENGINE must be d1 or libsql, not ${sqliteEngine}`)
const libsql = sqliteEngine === "libsql"

export const engineAlias: Record<string, string> = libsql ? { miniflare: path.resolve(import.meta.dirname, "fixtures/libsql/engine.mjs") } : {}

/** The crash suites start plain Node processes, which inherit NODE_OPTIONS. The phase keeps this run's evidence apart: it never certifies D1. */
export const engineEnv: Record<string, string> = libsql
  ? { FRAMEWORK_CONFORMANCE_PHASE: "libsql", NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(path.resolve(import.meta.dirname, "fixtures/libsql/registerEngine.mjs")).href}`.trim() }
  : {}

/** Suites of the Workers runtime itself: no D1 database is involved, so there is nothing to run on libSQL. */
export const engineExclude: string[] = libsql ? ["integration/d1/r2ObjectStore.integration.test.ts", "integration/d1/fieldEncryptionWorker.integration.test.ts", "integration/d1/liveDurableObject.integration.test.ts"] : []
