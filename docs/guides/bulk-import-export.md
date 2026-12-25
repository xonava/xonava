# Bulk import and export

Import CSV or NDJSON files into an entity, and export its rows, as ordinary jobs. A row is written by the entity's generated
create or update handler, and an export reads its list handler, so a job can do nothing its requester could not do over the API.
The rules are in [the spec](../spec/bulk.md).

## Turn it on

Nothing is open by default. `createBulk` takes the compiled entity, the same runtime you give `CRUD()`, the bulk definition
and the stores. It returns job definitions to register with your dispatcher and HTTP handlers to mount.

```ts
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
```

`stores` is:

| Field | What it is |
| --- | --- |
| `objects` | An [object store](../spec/object-store.md) for the uploaded and exported files. |
| `jobs`, `progress` | The job store and job progress store of your database. No new table or migration is needed. |
| `resolveSession(authority)` | The requester's session **as it is now**, or `null` when they may no longer act. It is asked before every batch, so read current roles. For a job an API key started, see below. |
| `reportError` | Optional; receives the unexpected errors of the job's writes. |

`CrudRuntime.cursorIntegrity` is needed for export, and `adapterDeps.createIdempotencyPort` for import. An entity with audit
entries needs `runtimeCapabilities.deferredExecution`, as its API routes do. On D1 the persistence provider needs the
idempotency, assertion, mutation assertion and (with audit) audit tables.

## Grant the actions

The requester needs the module actions `import` or `export` (ABAC allow and module entitlement) on top of the rights a row needs:
`create` or `update` for an import, `read` for an export.

## Import

1. `POST .../uploads?format=csv` with the file as the body and a `Content-Length`. Options: `delimiter`, `formulaGuard=false`.
   The answer is an `uploadId` and the SHA-256 of the file.
2. `POST .../imports/validate` `{ "uploadId" }` is a dry run: counts of rows that would be created, updated and refused. It
   writes nothing.
3. `POST .../imports` `{ "uploadId" }` with an `Idempotency-Key` starts the job. The same key starts one job.
4. `GET .../imports?jobId=` shows progress; `GET .../imports/report?jobId=` is the NDJSON list of refused rows (row, column,
   code); `POST .../imports/cancel` `{ "jobId" }` stops it at the next row or batch. Rows already written stay.

A CSV file needs a header row. An empty cell means "not given": the field is left out of the row, so CSV cannot clear a field or
set an empty string. An NDJSON `null` does clear a field that your validation accepts as null. Numbers, booleans (`true`, `false`) and JSON columns are converted from their text.

A file that is not valid UTF-8 or CSV, has an unknown, repeated or missing column, or is over a limit is refused before the
first row is written. `onError: "stop"` ends the job at the first refused row; rows written before it stay.

### Jobs started with an API key

The job runs under the key's scopes. The key needs `import` with `create` or `update` (or both, for upsert), or `export` with
`read`. Give the dispatcher `authorityRevalidator: identity.authorityRevalidator()`, and answer `resolveSession` with
`authority.provenance.actor` and `subject` themselves and `authority.scope`: a copy, or a principal without the key's
restriction, stops the job. A key revoked or expired before an attempt starts stops the job; an attempt that is already
running finishes unless `resolveSession` returns `null`. Cancel the job to stop it. The files are still removed.

## Typed calls

`createBulkRouteContracts` (`@xonava/adapters/openapi`) declares every route above, so `createOperationClient` calls them all and
`generateOpenApiDocument` documents them (`operations`). Set `maxUploadBytes` to your `import.maxBytes` when it is not the
default, and add your CSRF header through the client's `headers`.

```ts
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
```

A browser on another origin reads `content-disposition` and `x-content-sha256` only when your CORS setup lists them in
`Access-Control-Expose-Headers`; without them the typed client refuses the report and the download.

## Export

`POST .../exports` with an `Idempotency-Key` and `{ "format": "csv", "query": "filters=...&sorting=..." }`, the query string of
a list request. `GET .../exports?jobId=` lists the parts when done; `GET .../exports/download?jobId=&part=1` returns one. The
parts of a CSV export joined in order are one file. Rows, masked values and hidden fields are what the list shows this caller.

**An export is not a snapshot.** Each page is a separate read, so a row changed while the job runs may appear in its old or new
state, and rows added or removed may or may not appear.

A finished export is a snapshot of what its requester could see when the pages were read. A download checks again that the
caller may still export and list, but not each row or field, so rights narrowed after the export do not change the file. Shorten
`lifetimeMs` or cancel the job if that matters.

## When files are removed

The `bulk.cleanup.<module>` job, one of the returned job definitions, deletes the files. Register it like the others; without
it nothing is removed.

| File | Removed |
| --- | --- |
| Uploaded data | When an import of it succeeds; otherwise `uploadLifetimeMs` after the upload (7 days by default), later if a job still uses it. |
| Upload description (`.json`) | `uploadLifetimeMs` after the upload, so that a repeated start still returns the same job. |
| Export parts and manifest | `lifetimeMs` (24 hours by default) after the export finishes. A failed or cancelled export is removed `lifetimeMs` plus the job timeout after it was started. |

A successful import removes its data, so a second import of the same upload needs a new upload. If the cleanup cannot be
enqueued, the upload or the export start fails.

## Live clients

With `live: { bus }` in the runtime, an import signals [live clients](live-updates.md#7-entities) once for each batch.

## Spreadsheet formulas

A CSV export puts `'` before a text that starts with `=`, `+`, `-`, `@`, tab or carriage return (plain numbers excepted), so a
spreadsheet shows it and does not run it. Importing such a file removes exactly that quote. Ask for `formulaGuard: false` only
for files no spreadsheet opens.
