import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ASYNC_D1_WORKER_SCRIPT, asyncD1Binding } from "./asyncD1.js"
import { bootstrapD1Fixture } from "../../fixtures/d1/bootstrap.js"
import { tolerateStaleConnections } from "./staleConnection.js"
import { applyShippedD1Migrations } from "./frameworkMigrations.js"

export type D1Database = Awaited<ReturnType<Miniflare["getD1Database"]>>

export interface D1Fixture {
  readonly db: D1Database
  readonly persistPath?: string
  /** The HTTP address of the Miniflare worker in front of the database, for clients in other processes (the soak workers). */
  endpoint(): Promise<URL>
  close(): Promise<void>
}

/** A local D1 database on Miniflare with nothing applied to it yet. */
export async function openBareD1(persistPath?: string): Promise<D1Fixture> {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: ASYNC_D1_WORKER_SCRIPT,
    compatibilityDate: "2025-09-01",
    d1Databases: { DB: "framework-certification" },
    ...(persistPath === undefined ? {} : { resourcePersistencePath: persistPath }),
  }))
  const db = tolerateStaleConnections(asyncD1Binding(mf))
  return { db, ...(persistPath === undefined ? {} : { persistPath }), endpoint: () => mf.ready, close: () => mf.dispose() }
}

export async function openD1Fixture(persistPath?: string): Promise<D1Fixture> {
  const fixture = await openBareD1(persistPath)
  await bootstrapD1Fixture(fixture.db)
  return fixture
}

/**
 * A fresh local D1 database migrated with the files shipped in `@xonava/adapters/migrations/d1/` (not the fixture bootstrap), in file
 * order, as a new deployment would apply them. The statements that target the deployment-owned `jobs` and `schedules` tables are
 * the only ones skipped; the rest, including every migration's row in `xonava_schema_version`, run.
 */
export async function openShippedD1Database(): Promise<D1Fixture & { skipped: string[] }> {
  const fixture = await openBareD1()
  try {
    return { ...fixture, skipped: await applyShippedD1Migrations(fixture.db as never) }
  } catch (error) {
    await fixture.close()
    throw error
  }
}

export async function temporaryD1Fixture(): Promise<D1Fixture & { cleanup(): Promise<void> }> {
  const persistPath = await mkdtemp(join(tmpdir(), "framework-d1-"))
  const fixture = await openD1Fixture(persistPath)
  return { ...fixture, cleanup: () => rm(persistPath, { recursive: true, force: true }) }
}
