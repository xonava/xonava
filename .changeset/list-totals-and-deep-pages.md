---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

List totals and deep pages: an offset list no longer counts every matching row by default.

- **`pagination.total`** on the entity (`pagination: { strategy: "offset", total, totalCap, maxOffset }`) and per route through `CRUD(definition, { pagination })`: `"bounded"` (new default), `"exact"` or `"none"`. A bounded list counts through the repository's `countUpTo(filter, totalCap + 1)` (`totalCap` defaults to 10 000), never `COUNT(*)`, and returns `rowCount` (at most the cap) with `rowCountCapped: true` when more rows matched. `"none"` runs no count at all: the page reads `pageSize + 1` rows and returns `pageInfo: { kind: "offset", hasNextPage, hasPreviousPage }` with no `rowCount`.
- **`?total=`** on a request lowers its own cost (`exact`, then `bounded`, then `none`); a request never raises a route above its setting, and an unknown value is refused with a `Fix:` message.
- **`pagination.maxOffset`** (default 10 000 rows): a deeper offset page is refused before any read, with a `Fix:` that points to cursor pagination. The tighter of it and `queryLimits.maxOffset` applies.
- A list runs at most one count: the `queryLimits.maxCount` probe is folded into the bounded count, and the count runs beside the page query (the repository counts and pages in parallel for an exact total; when `maxCount` is set the guard still runs first). A repository without `countUpTo` is refused for bounded totals and `maxCount` instead of counting in full; the PostgreSQL, MySQL and D1 repositories all implement it.
- Repositories: offset pagination takes `probeNextPage: true` (read one row past the page, report `pageInfo.hasNextPage` and `hasPreviousPage`, no count); the repository contract suite checks it.
- OpenAPI documents `rowCountCapped`, the `pageInfo` of a no-count page and the `total` parameter; the typed client exposes `total`, `rowCountCapped` and `CrudOffsetPageInfo`. The list cache key includes the effective total mode and cap, so lists start cold after the upgrade.

Upgrade note (draft for the 0.9 upgrade notes). The default total changes from exact to bounded, and `maxOffset` now defaults to 10 000. A client that reads `rowCount` still gets it, but past 10 000 matches it is a lower bound: check `rowCountCapped`. To restore the 0.8 behaviour for a route set `pagination: { strategy: "offset", total: "exact" }` on the entity (or `pagination: { total: "exact" }` in `CRUD()`), and raise `maxOffset` (or set `queryLimits.maxOffset`) if you serve pages deeper than 10 000 rows. A test or custom repository used behind a list route needs `countUpTo(filter, limit)`. The OpenAPI baseline gains additive properties and parameters (`rowCountCapped`, `pageInfo`, `total`).
