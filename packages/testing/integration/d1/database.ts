import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ASYNC_D1_WORKER_SCRIPT, asyncD1Binding } from "./asyncD1.js"
import { bootstrapD1Fixture } from "../../fixtures/d1/bootstrap.js"
import { tolerateStaleConnections } from "./staleConnection.js"
import { applyShippedD1Migrations } from "./frameworkMigrations.js"

import type { FrameworkDomain } from "@xonava/adapters/migrate"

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

/** A fresh local D1 database with these domains and the ones they need (default: every shipped domain). */
export async function openShippedD1Database(domains?: readonly FrameworkDomain[]): Promise<D1Fixture> {
  const fixture = await openBareD1()
  try {
    await applyShippedD1Migrations(fixture.db, domains)
    return fixture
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
