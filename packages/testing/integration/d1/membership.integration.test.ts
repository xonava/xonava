import { afterAll, beforeAll, describe, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { appointments, assertMembershipBatch, assertMembershipPagesAndIncludes, assertMembershipDifferential, assertMembershipForgery, assertMembershipRepository, linkDescriptor, type MembershipStore } from "../shared/membership.js"

const rows = sqliteTable("mb_appointment", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), version: integer("version").notNull(), title: text("title").notNull(), note: text("note").notNull() })
const links = sqliteTable("mb_link", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), appointmentId: text("appointment_id").notNull(), staffId: text("staff_id").notNull(), deletedAt: text("deleted_at") })
const assertions = sqliteTable("mb_assertions", { scope: text("scope"), key: text("key"), fingerprint: text("fingerprint"), token: text("token"), expectedAffectedRows: integer("expected_affected_rows"), actualAffectedRows: integer("actual_affected_rows") })

let fixture: D1Fixture
let store: MembershipStore

beforeAll(async () => {
  fixture = await openShippedD1Database()
  const d1 = fixture.db
  for (const statement of [
    "CREATE TABLE mb_assertions (scope TEXT, key TEXT, fingerprint TEXT, token TEXT, expected_affected_rows INTEGER, actual_affected_rows INTEGER, CHECK (expected_affected_rows IS NULL OR expected_affected_rows = actual_affected_rows))",
    "CREATE TABLE mb_appointment (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL, note TEXT NOT NULL)",
    "CREATE TABLE mb_link (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, appointment_id TEXT NOT NULL, staff_id TEXT NOT NULL, deleted_at TEXT)",
    "CREATE INDEX mb_link_member ON mb_link (appointment_id, staff_id, tenant_id)",
  ]) await d1.exec(statement)
  const orm = drizzle(d1 as never)
  const registry = new DrizzleEntityRegistry()
    .register(appointments, rows, { id: rows.id, tenantId: rows.tenantId, version: rows.version, title: rows.title, note: rows.note })
    .register(linkDescriptor, links, { id: links.id, tenantId: links.tenantId, appointmentId: links.appointmentId, staffId: links.staffId, deletedAt: links.deletedAt })
  store = {
    provider: createDrizzlePersistenceProvider({ db: orm as never, registry, mutationAssertionTable: assertions }),
    reset: async (nextRows, nextLinks) => {
      await orm.delete(rows)
      await orm.delete(links)
      for (const row of nextRows) await orm.insert(rows).values(row)
      for (const link of nextLinks) await orm.insert(links).values(link)
    },
  }
})
afterAll(async () => { await fixture?.close() })

describe("D1 membership fields", () => {
  it("agrees with the reference model over HTTP for lists, records and writes", async () => { await assertMembershipDifferential(store) }, 120_000)
  it("believes no members a caller writes into a body", async () => { await assertMembershipForgery(store) }, 60_000)
  it("constrains semantic batch updates, deletes and checks", async () => { await assertMembershipBatch(store) }, 60_000)
  it("agrees over cursor pages and includes", async () => { await assertMembershipPagesAndIncludes(store) }, 60_000)
  it("agrees in the repository and keeps the field out of the caller's reach", async () => { await assertMembershipRepository(store) }, 60_000)
})
