// Source of truth for step 1 of the README "Quick start". documentationExamples.test.ts checks that the README
// block appears here verbatim; defineDrizzleEntityEquivalence.test.ts checks that it equals the hand-written form.
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { DrizzleEntityRegistry, defineDrizzleEntity } from "@xonava/adapters/drizzle-pg";

export const projectTable = pgTable("projects", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  version: integer("version").notNull(),
});

export const registry = new DrizzleEntityRegistry();

export const projects = defineDrizzleEntity(projectTable, {
  registry,
  moduleKey: "tenant.projects",
  entity: { name: "project" },
  entityScope: { kind: "tenant" },
  policy: { customCapabilityKey: "projects" },
}).definition;
