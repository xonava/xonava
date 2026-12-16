// --8<-- table
import { boolean, integer, pgTable, text } from "drizzle-orm/pg-core"

export const taskTable = pgTable("tasks", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  ownerId: text("owner_id").notNull(),
  title: text("title").notNull(),
  done: boolean("done").notNull().default(false),
  version: integer("version").notNull(),
})
// --8<-- end

// --8<-- entity
import { DrizzleEntityRegistry, defineDrizzleEntity } from "@xonava/adapters/drizzle-pg"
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
