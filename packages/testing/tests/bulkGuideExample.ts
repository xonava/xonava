import { createOperationClient } from "@xonava/adapters/client"
import { createBulkRouteContracts } from "@xonava/adapters/openapi"

export const bulkClient = (baseUrl: string) => createOperationClient(createBulkRouteContracts({ basePath: "/items/bulk" }), { baseUrl })

// A Blob or bytes, not a stream: the upload needs a Content-Length.
export const uploadCsv = (client: ReturnType<typeof bulkClient>, file: Blob) =>
  client.upload({ query: { format: "csv" }, body: file, contentType: "text/csv" })

export async function downloadPart(client: ReturnType<typeof bulkClient>, jobId: string, part: number) {
  const found = await client.exportDownload({ query: { jobId, part } })
  if (!found.ok) return undefined
  return { file: await new Response(found.data).blob(), sha256: found.responseHeaders["x-content-sha256"] }
}

import { createBulk, bulkOpenApiPaths, type BulkRuntime } from "@xonava/adapters/bulk"
import type { CrudRuntime } from "@xonava/adapters/http"
import type { CompiledEntityDefinition } from "@xonava/core/entity"
import type { JobRegistry } from "@xonava/core/execution"

export function createItemBulk(items: CompiledEntityDefinition<Record<string, unknown>>, runtime: CrudRuntime, stores: BulkRuntime, registry: JobRegistry) {
  const bulk = createBulk(items, runtime, {
    import: { mode: "upsert", key: "sku", fields: ["sku", "name", "qty", "owner"], maxRows: 50_000, batchSize: 100, onError: "continue" },
    export: { fields: ["sku", "name", "qty"], maxRows: 100_000 },
  }, stores)
  for (const job of bulk.jobs) registry.register(job)

  const handlers = bulk.handlers
  const routes = {
    "POST /items/bulk/uploads": handlers.upload!,
    "POST /items/bulk/imports/validate": handlers.validate!,
    "POST /items/bulk/imports": handlers.start!,
    "GET /items/bulk/imports": handlers.status!,
    "POST /items/bulk/imports/cancel": handlers.cancel!,
    "GET /items/bulk/imports/report": handlers.report!,
    "POST /items/bulk/exports": handlers.exportStart!,
    "GET /items/bulk/exports": handlers.exportStatus!,
    "POST /items/bulk/exports/cancel": handlers.exportCancel!,
    "GET /items/bulk/exports/download": handlers.exportDownload!,
  }
  return { bulk, routes, paths: bulkOpenApiPaths(bulk.definition, "/items/bulk") }
}
