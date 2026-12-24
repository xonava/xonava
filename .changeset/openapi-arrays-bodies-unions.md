---
"@xonava/adapters": minor
"@xonava/core": minor
"@xonava/testing": minor
---

Route contracts take array query parameters, `empty()` responses, `binary()` and `text()` bodies, discriminated `oneOf` and
response headers, in the document, the typed client, the new `readRouteQuery` / `readRouteBody` and the behaviour check.
The bulk upload, error report and part download are now contracts (`createBulkRouteContracts`).

Behaviour changes: a bulk success carries `x-correlation-id`; a
part download without `part` answers 400 instead of 404; `diffOpenApiDocuments` reports a media type added to a response as
breaking; `createBulkRouteContracts` returns three more contracts, so code that iterates them sees `upload`, `report` and
`exportDownload`.
