import { describe, expect, it } from "vitest"
import { defineBulk } from "@xonava/core/bulk"
import { bulkOpenApiPaths } from "../bulk/openapi"
import { webhookRouteContracts } from "../http/webhooks"
import { notificationRouteContracts } from "../http/notifications"
import { createApprovalRouteContracts, createMachineIdentityRouteContracts, generateOpenApiDocument } from "../openapi"

describe("approvals, webhooks, API keys and bulk in one document", () => {
  it("has one path item per route and no operationId twice", () => {
    const document = generateOpenApiDocument(
      { resources: [], operations: [...Object.values(createApprovalRouteContracts()), ...Object.values(webhookRouteContracts()), ...Object.values(notificationRouteContracts()), ...Object.values(createMachineIdentityRouteContracts())] },
      { title: "t", version: "1", securitySchemes: { session: { type: "apiKey", in: "cookie", name: "s" } } },
    )
    const definition = defineBulk({ moduleKey: "stock.items", entity: { name: "item", primaryKey: "id", fields: { id: { type: "string" }, sku: { type: "string" } } } }, {
      import: { mode: "create", fields: ["sku"], maxRows: 10, batchSize: 1, onError: "stop" }, export: { fields: ["sku"], maxRows: 10 },
    })
    const bulk = bulkOpenApiPaths(definition, "/items")
    for (const path of Object.keys(bulk)) expect(Object.keys(document.paths), path).not.toContain(path)
    const paths = { ...(document.paths as Record<string, Record<string, unknown>>), ...bulk }
    const operations = Object.values(paths).flatMap((item) => Object.values(item) as { operationId: string }[])
    const ids = operations.map((operation) => operation.operationId)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toEqual(expect.arrayContaining(["machineIdentity.createKey", "webhooks.deliveries.replay", "notifications.read-all", "approvals.apply", "stock.items.bulk.start"]))
    // Two routes that differ only in a parameter name would be one route to a router.
    const shapes = Object.entries(paths).flatMap(([path, item]) => Object.keys(item).map((method) => `${method} ${path.replace(/\{[^}]+\}/g, "{}")}`))
    expect(new Set(shapes).size).toBe(shapes.length)
  })
})
