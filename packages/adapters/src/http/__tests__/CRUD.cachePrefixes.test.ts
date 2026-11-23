import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { integer, pgTable, text } from "drizzle-orm/pg-core"
import { ConfigurationError } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { DrizzleEntityRegistry } from "@xonava/adapters/drizzle-pg"
import { CRUD } from "../crud"
import { canonicalRequestNormalization, trustedSession } from "./canonicalRequest"

type Row = { id: string; tenantId: string; name: string; version: number }

function entity(moduleKey: string, name: string, cache: false | { tag: string; keyPrefix: string }) {
  return defineEntity<Row, { name: string }, { name: string }>({
    moduleKey,
    entity: { name, primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } } },
    entityScope: { kind: "tenant" },
    policy: { skipCapabilityCheck: true },
    cache,
    audit: false,
    validation: { createBody: z.object({ name: z.string() }), updateBody: z.object({ name: z.string() }), idParams: z.object({ id: z.string() }) },
  })
}

function runtime(resources?: Parameters<typeof CRUD>[1]["resources"]) {
  return {
    adapterDeps: {
      assertValidCsrf: vi.fn(),
      resolveAbacBundle: vi.fn(),
      createIdempotencyPort: vi.fn(),
    },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: "tenant-1" }), "billing"),
    scope: { scope: "tenant" as const },
    createPersistence: vi.fn(),
    getCacheAdapter: vi.fn(async () => ({} as never)),
    ...(resources ? { resources } : {}),
  }
}

const invoices = entity("billing", "invoice", { tag: "billing.invoice", keyPrefix: "shared" })
const contacts = entity("crm", "contact", { tag: "crm.contact", keyPrefix: "shared" })
const orders = entity("billing", "order", { tag: "billing.order", keyPrefix: "billing-order" })
const refunds = entity("billing", "refund", false)

function refusal(fn: () => unknown): unknown {
  try { fn() } catch (caught) { return caught }
  return undefined
}

describe("CRUD() cache key prefix check over the resources it is given", () => {
  it("refuses a definition whose explicit prefix duplicates a CRUD resource, naming both entities", () => {
    const error = refusal(() => CRUD(orders, runtime([invoices, contacts])))
    expect(error).toBeInstanceOf(ConfigurationError)
    expect((error as Error).message).toBe(
      'Entities "billing:invoice" and "crm:contact" share the cache key prefix "shared"; each entity needs its own.',
    )
  })

  it("refuses the clash from either side of the pair", () => {
    expect(() => CRUD(contacts, runtime([invoices]))).toThrow(ConfigurationError)
    expect(() => CRUD(invoices, runtime([contacts]))).toThrow(/crm:contact.*billing:invoice|billing:invoice.*crm:contact/)
  })

  it("refuses a prefix equal to another resource's explicit prefix, naming both entities", () => {
    const explicit = entity("crm", "lead", { tag: "crm.lead", keyPrefix: "billing-order" })
    expect(() => CRUD(explicit, runtime([orders]))).toThrow(/crm:lead.*billing:order|billing:order.*crm:lead/)
  })

  it("accepts distinct explicit prefixes and disabled caching", () => {
    expect(() => CRUD(orders, runtime([invoices, refunds, entity("crm", "contact", { tag: "crm.contact", keyPrefix: "crm-contact" })]))).not.toThrow()
  })

  it("does not report a definition against itself when it is repeated in the list", () => {
    expect(() => CRUD(invoices, runtime([invoices, invoices]))).not.toThrow()
  })

  it("keeps the check on when the same set is passed to every CRUD() call of the set", () => {
    const set = [invoices, orders]
    expect(() => CRUD(invoices, runtime(set))).not.toThrow()
    expect(() => CRUD(orders, runtime(set))).not.toThrow()
  })

  it("refuses a resource that is not a compiled entity definition", () => {
    const raw = { ...invoices }
    expect(() => CRUD(orders, runtime([raw as never]))).toThrow(/resources must be entity definitions created by defineEntity/)
  })

  it("checks a registry entity together with CRUD resources, reporting the clash once", () => {
    // The registry's own check passes for this entity; the CRUD call sees the clash with the set it is given.
    const registry = new DrizzleEntityRegistry()
    const pgRows = pgTable("rows", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), version: integer("version").notNull() })
    registry.register(invoices, pgRows, { id: pgRows.id, tenantId: pgRows.tenantId, name: pgRows.name, version: pgRows.version })
    expect(() => CRUD(contacts, runtime([invoices]))).toThrow(ConfigurationError)
    // The same definition given to both the registry and CRUD is one resource.
    expect(() => CRUD(invoices, runtime([invoices]))).not.toThrow()
  })
})
