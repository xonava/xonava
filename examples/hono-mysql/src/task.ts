// --8<-- table
import { boolean, int, mysqlTable, varchar } from "drizzle-orm/mysql-core"

export const taskTable = mysqlTable("tasks", {
  id: varchar("id", { length: 128 }).primaryKey(),
  tenantId: varchar("tenant_id", { length: 128 }).notNull(),
  ownerId: varchar("owner_id", { length: 128 }).notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  done: boolean("done").notNull().default(false),
  version: int("version").notNull(),
})
// --8<-- end

// --8<-- entity
import { DrizzleMySqlEntityRegistry, defineDrizzleEntity } from "@xonava/adapters/drizzle-mysql"
import type { VersionedEntityDescriptor } from "@xonava/core/persistence"

export const MODULE_KEY = "app.tasks"

export type Task = typeof taskTable.$inferSelect

export const registry = new DrizzleMySqlEntityRegistry()

export const tasks = defineDrizzleEntity(taskTable, {
  registry,
  moduleKey: MODULE_KEY,
  entity: { name: "task", fields: { id: { type: "uuid" } } },
  entityScope: { kind: "tenant" },
  // Members hold no capability strings; ownership is decided per row by the ABAC policy. This skips only the capability-key
  // check: the module entitlement and the ABAC action and row checks still run.
  policy: { skipCapabilityCheck: true },
  cache: false,
  audit: false,
}).definition

// The same descriptor, typed as versioned, for repositories used inside an operation.
export const taskEntity: VersionedEntityDescriptor<Task> = { ...tasks.entity, versionField: "version" }
// --8<-- end
