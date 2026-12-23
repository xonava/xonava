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
| `objects` | An [object store](object-storage.md) for the uploaded and exported files. |
| `jobs`, `progress` | The job store and job progress store of your database. No new table or migration is needed. |
| `resolveSession(authority)` | The requester's session **as it is now**, or `null` when they may no longer act. It is asked before every batch, so read current roles. |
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

A CSV file needs a header row. An empty cell means "no value": the field is left out, so an import cannot set a field to null or
to an empty string (use NDJSON). Numbers, booleans (`true`, `false`) and JSON columns are converted from their text.

A file that is not valid UTF-8 or CSV, has an unknown, repeated or missing column, or is over a limit is refused before the
first row is written. `onError: "stop"` ends the job at the first refused row; rows written before it stay.

## Export

`POST .../exports` with an `Idempotency-Key` and `{ "format": "csv", "query": "filters=...&sorting=..." }`, the query string of
a list request. `GET .../exports?jobId=` lists the parts when done; `GET .../exports/download?jobId=&part=1` returns one. The
parts of a CSV export joined in order are one file. Rows, masked values and hidden fields are what the list shows this caller.

**An export is not a snapshot.** Each page is a separate read, so a row changed while the job runs may appear in its old or new
state, and rows added or removed may or may not appear.

Files are downloadable for `lifetimeMs` (24 hours by default) and are deleted on the first download attempt after that. Set a
lifecycle rule on the bucket for files nobody asks for again.

## Spreadsheet formulas

A CSV export puts `'` before a text that starts with `=`, `+`, `-`, `@`, tab or carriage return (plain numbers excepted), so a
spreadsheet shows it and does not run it. Importing such a file removes exactly that quote. Ask for `formulaGuard: false` only
for files no spreadsheet opens.
