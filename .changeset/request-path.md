---
"@xonava/core": minor
"@xonava/adapters": minor
---

Cheaper requests, and ABAC projection pushdown is the default for list routes.

- **Pushdown is on by default.** An ABAC list route that names `fields` reads only those columns, the key and version columns, the columns its policies and includes need, and the sort fields of a cursor route; the response is byte-identical to the full read. `list: { abacProjection: "full" }` restores the 0.9 read of every column. A route whose read set cannot be resolved (a condition on a name that is not a column), and a `crud.list.projectResult` hook that does not declare `list.projectResultReads`, still read the full row. The cached pages of such lists are keyed by their read set, so each misses once after the upgrade.
- **Less framework work per request, same results.** An execution scope's id is encoded once per distinct scope instead of at every comparison (the scope is still validated on every call), and a row's field-read decision is reused between rows that match the same policies. Responses, refusals, fingerprints and cache keys are unchanged; differential tests compare both against the 0.9 code. Measured without a database, a 50-row list under a masking policy costs about a third less framework CPU per request (see `docs/performance`).
- `bench:compare` times the HTTP path (list with default totals, deep cursor page, list and detail under a masking bundle, update) and treats a request the two releases answer differently as not comparable.
