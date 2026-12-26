import type { FrameworkDomain } from "@xonava/adapters/migrate"
import { readShippedMigrations, readSuiteTables } from "../domainFiles.js"
import { POSTGRES_FIXTURE_SCHEMA } from "./schema.js"

export interface PgFixtureClient { query(sql: string): Promise<unknown> }

/** Applies the shipped files of these domains (default: all) to `schema`; the files are written against `framework_test`. Safe to re-run. */
export async function applyShippedPgMigrations(client: PgFixtureClient, schema: string = POSTGRES_FIXTURE_SCHEMA, domains?: readonly FrameworkDomain[]): Promise<void> {
  for (const file of await readShippedMigrations("postgres", domains)) await client.query(file.sql.replaceAll(POSTGRES_FIXTURE_SCHEMA, schema))
}

/** Every shipped table, and the tables of the suites. */
export async function bootstrapPostgresFixture(client: PgFixtureClient): Promise<void> {
  await applyShippedPgMigrations(client)
  await client.query(await readSuiteTables("postgres"))
}
