import { describe, expect, it } from "vitest"
import { z } from "zod"
import { generateOpenApiDocument } from "../generateOpenApiDocument"
import { archive, assignWarehouse, health, warehouseOptions } from "./contractFixtures"
import { bindings, compiled, FIELDS, OPTIONS, resource } from "./openapiFixtures"

// The whole document, key for key: a change to anything the generator writes shows here, and is reviewed as a change to the contract.
const text = (document: unknown): string => `${JSON.stringify(document, null, 2)}\n`

describe("golden documents", () => {
  it("an authenticated, versioned module with every route and a required idempotency key", async () => {
    const document = generateOpenApiDocument(compiled(resource()), { ...OPTIONS, description: "Golden", servers: [{ url: "https://api.example.test", description: "production" }] })
    await expect(text(document)).toMatchFileSnapshot("./golden/orders.openapi.json")
  })

  it("a read-only module with no version field", async () => {
    const definition = resource({
      path: "/catalog",
      input: {
        moduleKey: "shop.catalog",
        entity: { name: "product", primaryKey: "id", tenantField: "tenantId", fields: { id: { type: "uuid" }, tenantId: { type: "string" }, title: { type: "string" }, price: { type: "decimal", precision: 8, scale: 2 }, tags: { type: "json" }, addedAt: { type: "datetime", nullable: true } } as never },
        routes: { create: false, update: false, delete: false },
        searchableColumns: ["title"], filterableColumns: ["title", "addedAt"], sortableColumns: ["title"],
        rateLimit: { list: { max: 5, timeWindow: 1000, consistency: "atomic" }, detail: { max: 5, timeWindow: 1000, consistency: "best-effort" } },
      },
    })
    const document = generateOpenApiDocument(compiled({ ...definition, routeBindings: bindings("/catalog", ["list", "detail"], undefined, "shop.catalog"), scope: { scope: "tenant" } }), { ...OPTIONS, title: "Catalog", version: "0.1.0" })
    await expect(text(document)).toMatchFileSnapshot("./golden/catalog.openapi.json")
  })

  it("two write modules: a custom id schema, rate-limited writes and a full-text search", async () => {
    const invoices = resource({
      path: "/invoices",
      scope: { scope: "tenant", csrfRequired: false },
      input: {
        moduleKey: "shop.invoices",
        entity: { name: "invoice", primaryKey: "id", tenantField: "tenantId", fields: FIELDS as never, immutableFields: ["kind"] },
        optimisticConcurrency: { versionField: "version" },
        validation: { createBody: z.object({}), updateBody: z.object({}), idParams: z.object({ id: z.string() }) },
        searchStrategy: { kind: "fullText", portKey: "search" },
        rateLimit: { create: { max: 5, timeWindow: 1000, consistency: "atomic" }, update: { max: 5, timeWindow: 1000, consistency: "atomic" }, delete: { max: 5, timeWindow: 1000, consistency: "atomic" } },
        filterFieldMeta: { state: { columnName: "status", kind: "string" } } as never,
      },
    })
    const document = generateOpenApiDocument(compiled({ ...invoices, routeBindings: bindings("/invoices", undefined, undefined, "shop.invoices"), update: { protectedFields: ["score"] } }), { ...OPTIONS, security: [{ session: [] }] })
    await expect(text(document)).toMatchFileSnapshot("./golden/invoices.openapi.json")
  })

  it("declared routes beside a CRUD module: a versioned idempotent write, reads, a public route and a derived key", async () => {
    const document = generateOpenApiDocument({ ...compiled(resource()), operations: [assignWarehouse, warehouseOptions, health, archive] }, OPTIONS)
    await expect(text(document)).toMatchFileSnapshot("./golden/operations.openapi.json")
  })
})
