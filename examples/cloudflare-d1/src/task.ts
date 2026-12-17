// --8<-- table
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"

export const taskTable = sqliteTable("tasks", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  ownerId: text("owner_id").notNull(),
  title: text("title").notNull(),
  done: integer("done", { mode: "boolean" }).notNull().default(false),
  version: integer("version").notNull(),
})
// --8<-- end

// --8<-- entity
import { DrizzleEntityRegistry, defineDrizzleEntity } from "@xonava/adapters/drizzle-d1"
import type { VersionedEntityDescriptor } from "@xonava/core/persistence"

export const MODULE_KEY = "app.tasks"

export type Task = typeof taskTable.$inferSelect

export const registry = new DrizzleEntityRegistry()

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
