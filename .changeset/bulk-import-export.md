---
"@xonava/core": minor
"@xonava/adapters": minor
---

Bulk import and export (`@xonava/core/bulk`, `@xonava/adapters/bulk`). CSV and NDJSON imports run as resumable jobs that write
each row through the generated create and update handlers with the requester's current rights; exports page through the list
handler. A cleanup job removes uploaded and exported files. HTTP handlers and OpenAPI paths are included. Opt-in; no migration. Core also gains an incremental `createSha256`. `createBulkRouteContracts` types the JSON routes for `createOperationClient`.
