import { afterAll, beforeAll, describe, it } from "vitest"
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { createDrizzleMySqlPersistenceProvider as createDrizzlePersistenceProvider, DrizzleMySqlEntityRegistry as DrizzleEntityRegistry } from "@xonava/adapters/drizzle-mysql"
import { openMySqlFixture } from "./database.js"
import { appointments, assertMembershipBatch, assertMembershipPagesAndIncludes, assertMembershipRace, assertMembershipDifferential, assertMembershipForgery, assertMembershipRepository, linkDescriptor, type MembershipStore } from "../shared/membership.js"

const rows = mysqlTable("mb_appointment", { id: varchar("id", { length: 64 }).primaryKey(), tenantId: varchar("tenant_id", { length: 64 }).notNull(), version: int("version").notNull(), title: varchar("title", { length: 64 }).notNull(), note: varchar("note", { length: 64 }).notNull() })
const links = mysqlTable("mb_link", { id: varchar("id", { length: 64 }).primaryKey(), tenantId: varchar("tenant_id", { length: 64 }).notNull(), appointmentId: varchar("appointment_id", { length: 64 }).notNull(), staffId: varchar("staff_id", { length: 64 }).notNull(), deletedAt: varchar("deleted_at", { length: 64 }) })

let fixture: Awaited<ReturnType<typeof openMySqlFixture>>
let store: MembershipStore

beforeAll(async () => {
  fixture = await openMySqlFixture()
  for (const statement of [
    "DROP TABLE IF EXISTS mb_appointment", "DROP TABLE IF EXISTS mb_link",
    // The server's default collation is case-insensitive: the comparisons must be byte-exact anyway.
    "CREATE TABLE mb_appointment (id varchar(64) primary key, tenant_id varchar(64) NOT NULL, version int NOT NULL, title varchar(64) NOT NULL, note varchar(64) NOT NULL)",
    "CREATE TABLE mb_link (id varchar(64) primary key, tenant_id varchar(64) NOT NULL, appointment_id varchar(64) NOT NULL, staff_id varchar(64) NOT NULL, deleted_at varchar(64), INDEX mb_link_member (appointment_id, staff_id, tenant_id))",
  ]) await fixture.pool.query(statement)
  const orm = fixture.db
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
afterAll(async () => { await fixture?.pool.end() })

describe("MySQL membership fields", () => {
  it("agrees with the reference model over HTTP for lists, records and writes", async () => { await assertMembershipDifferential(store) }, 120_000)
  it("believes no members a caller writes into a body", async () => { await assertMembershipForgery(store) }, 60_000)
  it("constrains semantic batch updates, deletes and checks", async () => { await assertMembershipBatch(store) }, 60_000)
  it("agrees over cursor pages and includes", async () => { await assertMembershipPagesAndIncludes(store) }, 60_000)
  it("refuses a write whose link another connection deleted after the decision", async () => { await assertMembershipRace(store) }, 60_000)
  it("agrees in the repository and keeps the field out of the caller's reach", async () => { await assertMembershipRepository(store) }, 60_000)
})
