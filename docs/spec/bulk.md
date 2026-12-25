# Bulk import and export

Status: 0.11. Code: `@xonava/core/bulk` (files, definition, jobs) and `@xonava/adapters/bulk` (writes and pages through the
generated handlers, HTTP). Guide: [bulk import and export](../guides/bulk-import-export.md). The keywords follow
[normative language](normative-language.md).

## Definition

1. Import and export MUST be declared per entity; without a definition nothing is open.
2. A definition MUST be refused when it is made if it names an unknown field, imports `id`, the tenant field or the version
   field, lacks a required `key` for update or upsert, or exceeds a ceiling.
3. An entity that requires approval MUST NOT have an import section. An export MAY be declared.

## Files

1. CSV is RFC 4180 (CRLF or LF, quoted fields with newlines and doubled quotes, optional BOM, one-character delimiter); NDJSON
   is one object per line. Both MUST be UTF-8; an invalid byte refuses the file.
2. Size, row size, column count and row count limits MUST be enforced while streaming.
3. Unknown, repeated and missing columns MUST be refused before the first write. So is a malformed file.
4. A source file is pinned by its SHA-256. A job MUST NOT continue on different bytes.
5. CSV export MUST neutralize a text starting with `=`, `+`, `-`, `@`, tab or CR (except a plain number) with a leading `'`,
   and an import with the guard on MUST remove exactly that quote.

## Import

1. Each row MUST be written by the entity's create or update handler, so validation, access decisions, field rules, tenant
   scope, encryption, audit, outbox, cache invalidation and idempotency are those of the API.
2. The requester's durable execution authority MUST be resolved again before each batch; when it no longer allows the action,
   the job stops. The row's own decision is taken at the write. A job an API key started MUST run under that key's restriction,
   never under the whole rights of its account.
3. Each row is committed with the idempotency receipt `bulk:<jobId>:<row>`. The checkpoint (offset, row, counts) is job
   progress, written under the job's fence after each row; for update and upsert the chosen action, id and version are saved
   before the write. A repeated attempt therefore writes no row twice and skips none. Rows are **not** grouped into one
   transaction: a stopped import keeps the rows already written. A target's `endBatch` runs after the last write of each batch,
   and cannot fail the import.
4. A job that was cancelled, retaken or claimed again MUST stop at the next row or batch.
5. A refused row is reported as row number, stable code, column when known and a fixed message, never a cell value. The
   report is bounded; the count of refused rows stays exact.

## Export

1. Pages MUST come from the list handler with cursor pagination, as the requester, so access, masking, omitted fields,
   filters and sorting are those of a list request. Only declared fields are written. `page` and `limit` are refused in the
   stored query.
2. The result is parts plus `manifest.json` with each part's row count, byte count and SHA-256.
3. Pages are separate reads: the export is not a snapshot.
4. Files are served only until `expiresAt`. A download rechecks the export right and the list, not the rows of the file.

## File removal

1. Every upload and export MUST have a `bulk.cleanup.<module>` job stored before its files; if that fails, the request fails.
2. The cleanup MUST NOT delete while a job using the files is queued or running, or before an export's `expiresAt`; it enqueues
   itself again. Deleting a missing object is success.
3. A successful import MUST delete the uploaded data, keeping its description until the cleanup.
4. The cleanup MUST NOT depend on the API key that uploaded or exported: it runs after that key is revoked or expired.

## Access

Uploads, jobs, reports and files belong to the tenant scope and principal that made them. To anyone else they do not exist
(404). Starting, cancelling and downloading are audited when the entity is audited.

## Codes

| Job error | Meaning |
| --- | --- |
| `BULK_ENCODING`, `BULK_MALFORMED`, `BULK_COLUMNS` | The file cannot be read as declared. |
| `BULK_FILE_TOO_LARGE`, `BULK_ROW_TOO_LARGE`, `BULK_TOO_MANY_COLUMNS`, `BULK_TOO_MANY_ROWS` | A limit. |
| `BULK_SOURCE_CHANGED` | The source bytes differ from the pinned SHA-256, or are gone. |
| `BULK_AUTHORITY_DENIED` | The requester may no longer import or export. |
| `BULK_ROW_FAILED` | `onError: "stop"` met a refused row. |
| `BULK_ROW_STATE_UNKNOWN` | A retried row cannot be matched to what was written before; see [limitations](../KNOWN-LIMITATIONS.md#bulk-import-and-export-011). |
| `BULK_STOPPED` | The job was cancelled or lost its claim. |
