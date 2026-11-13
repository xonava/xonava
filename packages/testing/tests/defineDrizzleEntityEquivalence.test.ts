import { describe, expect, it } from "vitest"
import { z } from "zod"
import { int, mysqlTable, varchar, bigint as mysqlBigint } from "drizzle-orm/mysql-core"
import { integer as pgInteger, pgSchema, pgTable, text as pgText } from "drizzle-orm/pg-core"
import { integer as sqliteInteger, sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core"
import { defineEntity } from "@xonava/core/entity"
import { defineDrizzleEntity as definePg, DrizzleEntityRegistry as PgRegistry } from "@xonava/adapters/drizzle-pg"
import { defineDrizzleEntity as defineMySql, DrizzleMySqlEntityRegistry } from "@xonava/adapters/drizzle-mysql"
import { defineDrizzleEntity as defineD1, DrizzleEntityRegistry as D1Registry } from "@xonava/adapters/drizzle-d1"
import { announcements, MODULE_KEY } from "./standaloneGuideExample"
import { crudCommittedReadPlatformDescriptor, crudCommittedReadTenantDescriptor } from "../integration/shared/crudCommittedRead"

/**
 * defineDrizzleEntity must produce exactly the definition and registry entry that the hand-written fixtures
 * declare, for the tables the integration suites declare them over (integration/{pg,mysql,d1}).
 */

// The standalone guide's entity (README "Standalone application"), as registered by integration/*/platformScope.
const pgAnnouncements = pgSchema("platform_scope_it").table("announcements", {
  id: pgText("id").primaryKey(), title: pgText("title").notNull(), region: pgText("region").notNull(), priority: pgInteger("priority").notNull(), version: pgInteger("version").notNull(),
})
const mysqlAnnouncements = mysqlTable("fw_platform_announcements", {
  id: varchar("id", { length: 100 }).primaryKey(), title: varchar("title", { length: 255 }).notNull(), region: varchar("region", { length: 100 }).notNull(),
  priority: int("priority").notNull(), version: int("version").notNull(),
})
const d1Announcements = sqliteTable("ps_announcements", {
  id: sqliteText("id").primaryKey(), title: sqliteText("title").notNull(), region: sqliteText("region").notNull(), priority: sqliteInteger("priority").notNull(), version: sqliteInteger("version").notNull(),
})
/** Everything the hand-written definition declares that a table cannot: the id is a uuid stored as text. */
const announcementOptions = {
  moduleKey: MODULE_KEY,
  entity: { name: "announcement", fields: { id: { type: "uuid" } } },
  entityScope: { kind: "platform", acknowledged: true },
  policy: { customCapabilityKey: "announcements" },
  cache: false,
  audit: false,
  validation: announcements.validation,
} as const

// The built-in CRUD committed-read suite's entities (integration/shared/crudCommittedRead), over each runner's tables.
const pgTenantItems = pgSchema("crud_committed_read_it").table("tenant_items", { id: pgText("id").primaryKey(), tenantId: pgText("tenant_id").notNull(), name: pgText("name").notNull(), version: pgInteger("version").notNull() })
const pgPlatformItems = pgSchema("crud_committed_read_it").table("platform_items", { id: pgText("id").primaryKey(), name: pgText("name").notNull(), version: pgInteger("version").notNull() })
const mysqlTenantItems = mysqlTable("ccr_tenant_items", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), name: varchar("name", { length: 255 }).notNull(), version: mysqlBigint("version", { mode: "number" }).notNull() })
const mysqlPlatformItems = mysqlTable("ccr_platform_items", { id: varchar("id", { length: 100 }).primaryKey(), name: varchar("name", { length: 255 }).notNull(), version: mysqlBigint("version", { mode: "number" }).notNull() })
const d1TenantItems = sqliteTable("ccr_tenant_items", { id: sqliteText("id").primaryKey(), tenantId: sqliteText("tenant_id").notNull(), name: sqliteText("name").notNull(), version: sqliteInteger("version").notNull() })
const d1PlatformItems = sqliteTable("ccr_platform_items", { id: sqliteText("id").primaryKey(), name: sqliteText("name").notNull(), version: sqliteInteger("version").notNull() })
const ccrBodies = { createBody: z.object({ name: z.string() }), updateBody: z.object({ name: z.string() }), idParams: z.object({ id: z.string() }) }
const ccrTenant = { moduleKey: "ccr.tenant", entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false, validation: ccrBodies } as const
const ccrPlatform = { moduleKey: "ccr.platform", entityScope: { kind: "platform", acknowledged: true }, policy: { skipCapabilityCheck: true }, cache: false, audit: false, validation: ccrBodies } as const

// The README quick start's entity, hand-written in the form the README showed before defineDrizzleEntity.
const projectTable = pgTable("projects", { id: pgText("id").primaryKey(), tenantId: pgText("tenant_id").notNull(), name: pgText("name").notNull(), version: pgInteger("version").notNull() })
const projectBody = z.object({ name: z.string().min(1) })
const projectOptions = { moduleKey: "tenant.projects", entityScope: { kind: "tenant" }, policy: { customCapabilityKey: "projects" }, validation: { createBody: projectBody, updateBody: projectBody, idParams: z.object({ id: z.string() }) } } as const

type Registry = { register(...args: never[]): unknown; get(name: string): unknown }
type Case = {
  label: string
  handWritten: () => unknown
  derived: (registry: never) => { definition: unknown }
  table: object
  columns: Record<string, unknown>
  registry: () => Registry
}

const columnsOf = (table: object, keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, (table as Record<string, unknown>)[key]]))
const ANNOUNCEMENT_KEYS = ["id", "title", "region", "priority", "version"] as const
const TENANT_KEYS = ["id", "tenantId", "name", "version"] as const
const PLATFORM_KEYS = ["id", "name", "version"] as const

const cases: Case[] = [
  { label: "PostgreSQL announcements", handWritten: () => announcements, derived: (registry) => definePg(pgAnnouncements, { ...announcementOptions, registry }), table: pgAnnouncements, columns: columnsOf(pgAnnouncements, ANNOUNCEMENT_KEYS), registry: () => new PgRegistry() as never },
  { label: "MySQL announcements", handWritten: () => announcements, derived: (registry) => defineMySql(mysqlAnnouncements, { ...announcementOptions, registry }), table: mysqlAnnouncements, columns: columnsOf(mysqlAnnouncements, ANNOUNCEMENT_KEYS), registry: () => new DrizzleMySqlEntityRegistry() as never },
  { label: "D1 announcements", handWritten: () => announcements, derived: (registry) => defineD1(d1Announcements, { ...announcementOptions, registry }), table: d1Announcements, columns: columnsOf(d1Announcements, ANNOUNCEMENT_KEYS), registry: () => new D1Registry() as never },
  ...([
    ["PostgreSQL", pgTenantItems, pgPlatformItems, definePg, () => new PgRegistry()],
    ["MySQL", mysqlTenantItems, mysqlPlatformItems, defineMySql, () => new DrizzleMySqlEntityRegistry()],
    ["D1", d1TenantItems, d1PlatformItems, defineD1, () => new D1Registry()],
  ] as const).flatMap(([dialect, tenantTable, platformTable, define, registry]): Case[] => [
    {
      label: `${dialect} committed-read tenant item`,
      handWritten: () => defineEntity({ ...ccrTenant, entity: crudCommittedReadTenantDescriptor }),
      derived: (target) => (define as (table: object, options: object) => { definition: unknown })(tenantTable, { ...ccrTenant, registry: target, entity: { name: crudCommittedReadTenantDescriptor.name } }),
      table: tenantTable, columns: columnsOf(tenantTable, TENANT_KEYS), registry: registry as never,
    },
    {
      label: `${dialect} committed-read platform item`,
      handWritten: () => defineEntity({ ...ccrPlatform, entity: crudCommittedReadPlatformDescriptor }),
      derived: (target) => (define as (table: object, options: object) => { definition: unknown })(platformTable, { ...ccrPlatform, registry: target, entity: { name: crudCommittedReadPlatformDescriptor.name } }),
      table: platformTable, columns: columnsOf(platformTable, PLATFORM_KEYS), registry: registry as never,
    },
  ]),
  {
    label: "PostgreSQL README quick start project",
    handWritten: () => defineEntity<{ id: string; tenantId: string; name: string; version: number }, z.infer<typeof projectBody>, z.infer<typeof projectBody>>({
      ...projectOptions,
      entity: { name: "project", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } } },
    }),
    derived: (registry) => definePg(projectTable, { ...projectOptions, registry, entity: { name: "project" } }),
    table: projectTable, columns: columnsOf(projectTable, TENANT_KEYS), registry: () => new PgRegistry() as never,
  },
]

describe("defineDrizzleEntity equals the hand-written definition and registration", () => {
  for (const testCase of cases) {
    it(testCase.label, () => {
      const handWritten = testCase.handWritten() as { entity: { name: string } }
      const manual = testCase.registry()
      manual.register(handWritten as never, testCase.table as never, testCase.columns as never)
      const registry = testCase.registry()
      const { definition } = testCase.derived(registry as never)

      expect(definition).toStrictEqual(handWritten)
      const entry = registry.get(handWritten.entity.name) as { table: unknown; columnMap: Record<string, unknown> }
      expect(entry).toStrictEqual(manual.get(handWritten.entity.name))
      expect(entry.table).toBe(testCase.table)
      for (const [key, column] of Object.entries(testCase.columns)) expect(entry.columnMap[key], key).toBe(column)
    })
  }
})
