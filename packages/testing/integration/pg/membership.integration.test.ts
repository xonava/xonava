import pg from "pg"
import { afterAll, beforeAll, describe, it } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-pg"
import { pgCertificationUrl } from "./database.js"
import { appointments, assertMembershipBatch, assertMembershipPagesAndIncludes, assertMembershipRace, assertMembershipDifferential, assertMembershipForgery, assertMembershipRepository, linkDescriptor, type MembershipStore } from "../shared/membership.js"

// Own schema: other suites use the same server concurrently.
const SCHEMA = "membership_it"
const s = pgSchema(SCHEMA)
const rows = s.table("mb_appointment", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), version: integer("version").notNull(), title: text("title").notNull(), note: text("note").notNull() })
const links = s.table("mb_link", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), appointmentId: text("appointment_id").notNull(), staffId: text("staff_id").notNull(), deletedAt: text("deleted_at") })

let pool: pg.Pool
let store: MembershipStore

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA};
    CREATE TABLE ${SCHEMA}.mb_appointment (id text primary key, tenant_id text NOT NULL, version integer NOT NULL, title text NOT NULL, note text NOT NULL);
    CREATE TABLE ${SCHEMA}.mb_link (id text primary key, tenant_id text NOT NULL, appointment_id text NOT NULL, staff_id text NOT NULL, deleted_at text);
    CREATE INDEX mb_link_member ON ${SCHEMA}.mb_link (appointment_id, staff_id, tenant_id);`)
  const orm = drizzle(pool)
  const registry = new DrizzleEntityRegistry()
    .register(appointments, rows, { id: rows.id, tenantId: rows.tenantId, version: rows.version, title: rows.title, note: rows.note })
    .register(linkDescriptor, links, { id: links.id, tenantId: links.tenantId, appointmentId: links.appointmentId, staffId: links.staffId, deletedAt: links.deletedAt })
  store = {
    provider: createDrizzlePersistenceProvider({ db: orm, registry } as never),
    reset: async (nextRows, nextLinks) => {
      await orm.delete(rows)
      await orm.delete(links)
      for (const row of nextRows) await orm.insert(rows).values(row)
      for (const link of nextLinks) await orm.insert(links).values(link)
    },
  }
})
afterAll(async () => { await pool?.end() })

describe("PostgreSQL membership fields", () => {
  it("agrees with the reference model over HTTP for lists, records and writes", async () => { await assertMembershipDifferential(store) }, 120_000)
  it("believes no members a caller writes into a body", async () => { await assertMembershipForgery(store) }, 60_000)
  it("constrains semantic batch updates, deletes and checks", async () => { await assertMembershipBatch(store) }, 60_000)
  it("agrees over cursor pages and includes", async () => { await assertMembershipPagesAndIncludes(store) }, 60_000)
  it("refuses a write whose link another connection deleted after the decision", async () => { await assertMembershipRace(store) }, 60_000)
  it("agrees in the repository and keeps the field out of the caller's reach", async () => { await assertMembershipRepository(store) }, 60_000)
})
