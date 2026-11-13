import { describe, expect, it } from "vitest"
import { z } from "zod"
import { int, mysqlTable, varchar, bigint as mysqlBigint } from "drizzle-orm/mysql-core"
import { integer as pgInteger, pgSchema, text as pgText } from "drizzle-orm/pg-core"
import { integer as sqliteInteger, sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core"
import { defineEntity } from "@xonava/core/entity"
import { defineDrizzleEntity as definePg, DrizzleEntityRegistry as PgRegistry } from "@xonava/adapters/drizzle-pg"
import { defineDrizzleEntity as defineMySql, DrizzleMySqlEntityRegistry } from "@xonava/adapters/drizzle-mysql"
import { defineDrizzleEntity as defineD1, DrizzleEntityRegistry as D1Registry } from "@xonava/adapters/drizzle-d1"
import { announcements, MODULE_KEY } from "./standaloneGuideExample"
import { projects as quickStartProjects, projectTable, registry as quickStartRegistry } from "./quickStartExample"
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

// The README quick start's entity (tests/quickStartExample.ts), against the hand-written form the README showed before.
const projectOptions = { moduleKey: "tenant.projects", entityScope: { kind: "tenant" }, policy: { customCapabilityKey: "projects" } } as const

type Registry = { register(...args: never[]): unknown; get(name: string): unknown }
type Define = (table: object, options: object) => { definition: unknown }
type Case = {
  label: string
  handWritten: () => unknown
  /** The definition built with defineDrizzleEntity and the registry it registered into. */
  derived: () => { definition: unknown; registry: Registry }
  table: object
  columns: Record<string, unknown>
  registry: () => Registry
}

const columnsOf = (table: object, keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, (table as Record<string, unknown>)[key]]))
const ANNOUNCEMENT_KEYS = ["id", "title", "region", "priority", "version"] as const
const TENANT_KEYS = ["id", "tenantId", "name", "version"] as const
const PLATFORM_KEYS = ["id", "name", "version"] as const

/** Calls a dialect's defineDrizzleEntity with a fresh registry of that dialect. */
function deriveWith(define: Define, newRegistry: () => Registry, table: object, options: object) {
  const registry = newRegistry()
  return { definition: define(table, { ...options, registry }).definition, registry }
}

const dialects = [
  { dialect: "PostgreSQL", define: definePg as Define, registry: () => new PgRegistry() as never as Registry, announcements: pgAnnouncements, tenantItems: pgTenantItems, platformItems: pgPlatformItems },
  { dialect: "MySQL", define: defineMySql as Define, registry: () => new DrizzleMySqlEntityRegistry() as never as Registry, announcements: mysqlAnnouncements, tenantItems: mysqlTenantItems, platformItems: mysqlPlatformItems },
  { dialect: "D1", define: defineD1 as Define, registry: () => new D1Registry() as never as Registry, announcements: d1Announcements, tenantItems: d1TenantItems, platformItems: d1PlatformItems },
]

const cases: Case[] = [
  ...dialects.flatMap(({ dialect, define, registry, announcements: announcementTable, tenantItems, platformItems }): Case[] => [
    {
      label: `${dialect} standalone guide announcement`,
      handWritten: () => announcements,
      derived: () => deriveWith(define, registry, announcementTable, announcementOptions),
      table: announcementTable, columns: columnsOf(announcementTable, ANNOUNCEMENT_KEYS), registry,
    },
    {
      label: `${dialect} committed-read tenant item`,
      handWritten: () => defineEntity({ ...ccrTenant, entity: crudCommittedReadTenantDescriptor }),
      derived: () => deriveWith(define, registry, tenantItems, { ...ccrTenant, entity: { name: crudCommittedReadTenantDescriptor.name } }),
      table: tenantItems, columns: columnsOf(tenantItems, TENANT_KEYS), registry,
    },
    {
      label: `${dialect} committed-read platform item`,
      handWritten: () => defineEntity({ ...ccrPlatform, entity: crudCommittedReadPlatformDescriptor }),
      derived: () => deriveWith(define, registry, platformItems, { ...ccrPlatform, entity: { name: crudCommittedReadPlatformDescriptor.name } }),
      table: platformItems, columns: columnsOf(platformItems, PLATFORM_KEYS), registry,
    },
  ]),
  {
    label: "PostgreSQL README quick start project",
    // Same validation objects on both sides: the derived default schemas are compared by identity.
    handWritten: () => defineEntity({
      ...projectOptions,
      validation: quickStartProjects.validation,
      entity: { name: "project", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } } },
    }),
    derived: () => ({ definition: quickStartProjects, registry: quickStartRegistry as never as Registry }),
    table: projectTable, columns: columnsOf(projectTable, TENANT_KEYS), registry: () => new PgRegistry() as never as Registry,
  },
]

describe("defineDrizzleEntity equals the hand-written definition and registration", () => {
  for (const testCase of cases) {
    it(testCase.label, () => {
      const handWritten = testCase.handWritten() as { entity: { name: string } }
      const manual = testCase.registry()
      manual.register(handWritten as never, testCase.table as never, testCase.columns as never)
      const { definition, registry } = testCase.derived()

      expect(definition).toStrictEqual(handWritten)
      const entry = registry.get(handWritten.entity.name) as { table: unknown; columnMap: Record<string, unknown> }
      expect(entry).toStrictEqual(manual.get(handWritten.entity.name))
      expect(entry.table).toBe(testCase.table)
      for (const [key, column] of Object.entries(testCase.columns)) expect(entry.columnMap[key], key).toBe(column)
    })
  }
})
