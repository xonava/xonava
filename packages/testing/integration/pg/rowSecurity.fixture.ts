import pg from "pg"
import { pgCertificationUrl } from "./database.js"

/** The three roles row security tells apart. Roles are cluster-wide, so their names are specific to this suite. */
export const OWNER_ROLE = "xonava_rls_it_owner"
export const APP_ROLE = "xonava_rls_it_app"
export const MAINTENANCE_ROLE = "xonava_rls_it_maintenance"
const PASSWORD = "wf-1"
/** A test key: 32 bytes of nothing secret. */
export const SIGNING_KEY = "wf-1".repeat(8)

export function roleUrl(role: string): string {
  const url = new URL(pgCertificationUrl())
  url.username = role
  url.password = PASSWORD
  return url.toString()
}

/** Creates the roles once, and lets the owner create schemas in this database. The certification user must be able to create roles. */
export async function ensureRoles(admin: pg.Pool): Promise<void> {
  for (const role of [OWNER_ROLE, APP_ROLE, MAINTENANCE_ROLE]) {
    await admin.query(`DO $$ BEGIN CREATE ROLE ${role} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`)
  }
  const database = (await admin.query("SELECT current_database() AS name")).rows[0].name as string
  await admin.query(`GRANT CREATE ON DATABASE "${database}" TO ${OWNER_ROLE}`)
}

export async function resetSchema(admin: pg.Pool, schema: string): Promise<void> {
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; DROP SCHEMA IF EXISTS xonava_rls CASCADE`)
  await admin.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${OWNER_ROLE}`)
}
