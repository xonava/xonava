# Page a list and choose its total

A list route answers one page. What it costs to answer should grow with the page, not with the table. This guide covers the
offset list: what a page reports as its total (`pagination.total`), how deep a page may start (`pagination.maxOffset`) and what to
use instead of a deep page (cursor pagination). For cursor pagination itself see [serve a public read](serve-a-public-read.md#page-by-cursor).

## The three totals

An offset list reports one of three totals. Declare the default on the entity, override it for one deployment in `CRUD()`:

```ts
const order = defineEntity({
  // ...
  pagination: { strategy: "offset", total: "bounded", totalCap: 10_000, maxOffset: 10_000 }, // these are the defaults
})

CRUD(order, { /* ... */ pagination: { total: "none" } }) // this route runs no count
```

| `total` | The page reports | The database runs |
| --- | --- | --- |
| `"bounded"` (default) | `rowCount`, at most `totalCap`, and `rowCountCapped` | one probe that reads at most `totalCap + 1` index rows, beside the page query |
| `"exact"` | `rowCount`, every matching row | one `COUNT(*)`, beside the page query |
| `"none"` | `pageInfo: { kind: "offset", hasNextPage, hasPreviousPage }` and no `rowCount` | the page query alone, which reads one row past the page |

**Bounded** is the default because an exact count of a large table is the most expensive part of most offset pages, and a screen
rarely needs the exact figure past a few thousand rows. `rowCountCapped: true` means more rows matched than `rowCount` counted, so
show "10 000+" and not "10 000". Below the cap `rowCount` is exact and `rowCountCapped` is `false`. A bounded count never runs
`COUNT(*)`: the repository's `countUpTo(filter, limit)` reads at most `limit` rows, so the cost is capped by `totalCap`, not by the table.

**Exact** is the behaviour before 0.9. Use it where the figure is part of the product (an invoice count, a report) and the table
is small enough or indexed well enough for `COUNT(*)`.

**None** is for the hottest lists and for infinite scroll: no count statement runs at all. The page reads `pageSize + 1` rows and
drops the extra one, so `hasNextPage` is exact on the last and next-to-last page alike, and `hasPreviousPage` is `page > 1`.

```json
{ "rows": [ /* pageSize rows */ ], "page": 2, "pageSize": 10, "pageInfo": { "kind": "offset", "hasNextPage": true, "hasPreviousPage": true } }
```

### A request can only lower the cost

`?total=none` (or `exact`, `bounded`) asks for less than the route is set to. The order is exact, then bounded, then none; the
cheaper of the route's setting and the request's wins, so a request never raises the cost of a route: `total=exact` on a bounded
route is ignored, `total=none` on any route skips the count. An unknown value is refused with a 400. The parameter has no effect on
a cursor route, which never reports a total. The typed client sends it as `list({ total: "none" })`.

### One count per list

`queryLimits.maxCount` refuses a query whose result is larger than the limit. It shares the one bounded count of the total: a list
runs at most one count statement. With `exact` and a `maxCount`, a result within the limit is counted exactly by that same probe; with
`none`, the probe still runs, because `maxCount` bounds the size of the result whatever the total. When `maxCount` is set the probe
runs first and the page query only if it passes, so an oversized query never reaches the page read; otherwise the count and the page
query run side by side. A custom repository must implement `countUpTo` for `bounded` totals and for `maxCount`; a repository without
it is refused at the first request with a message that says so, rather than counted in full.

## Deep pages

`maxOffset` (default 10 000 rows) is the deepest row an offset page may start at: page `p` of size `s` starts at `(p - 1) * s`.
A deeper page is refused with a 400, because the database still reads and discards every skipped row. If a public list also sets
its `limits.maxOffset`, the tighter limit applies. To read further than the limit,
page by cursor, which costs the same on the millionth row as on the first.

## What changed in 0.9

The default total is now `"bounded"`, and `maxOffset` now defaults to 10 000. To keep the 0.8 behaviour on a route, set
`pagination: { strategy: "offset", total: "exact", maxOffset: <your limit> }`. Responses that carry `rowCount` still do; they now
also carry `rowCountCapped`.

## One setting for all lists

Set `defaults.pagination` on the runtime. Every offset list takes it, and an entity overrides each value on its own:

```ts
const runtime = { ...services, defaults: { pagination: { pageSize: 25, totalCap: 5_000 } } }
```

`pageSize` is 10 and `maxPageSize` is 100 unless you change them. A page never has more than 100 rows.

Every setting, with its default, its range and where it is set, is in the [settings reference](../reference/settings.md).
