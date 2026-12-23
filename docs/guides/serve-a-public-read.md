# Serve a public read

Declare an explicit anonymous read on the entity, then bind the list or detail route to a `public` route.

```ts
const article = defineEntity({
  // ...
  publicRead: {
    catalog,
    list: {
      policies: [{ /* allow read, scope tenant_default */ }],
      fields: ["id", "title", "publishedAt"],
      limits: { maxPageSize: 50, maxOffset: 1000, maxPredicateNodes: 8, maxSortFields: 2 },
    },
    detail: { policies, fields: ["id", "title", "body", "publishedAt"] },
  },
})
```

Requirements: a `rateLimit` for the route, `resolveClientIp` in the HTTP dependencies, and a resolver scope whose target kind is the entity's scope kind. Included entities need their own `publicRead`. Create, update and delete cannot be public. See [public reads](../spec/public-reads.md) for the full rules.

## Page by cursor

A public list pages by offset unless the entity declares cursor pagination (an offset list reports a bounded total by default; see [page a list and choose its total](list-pagination-and-totals.md)). Declare it on the entity and give `CRUD()` the key that signs cursors:

```ts
const article = defineEntity({
  // ...
  listDefaults: { sortColumn: "id" },
  pagination: { strategy: "cursor", uniqueFields: ["id"], cursorTtlMs: 15 * 60_000 },
  publicRead: { catalog, list: { policies, fields: ["id", "title", "publishedAt"], limits } },
})

CRUD(article, { /* ... */ cursorIntegrity })
```

`cursorIntegrity` is a `CursorIntegrityPort` over a secret key (use `createRotatingCursorIntegrity` to rotate it). The default ordering column must be one of `uniqueFields`, and every unique field must be in the public `fields`, because a cursor carries the sort values of its row. A client pages with the `pageInfo` of each page:

```ts
const first = await client.articles.list({ limit: 20 })
if (first.ok && first.data.pageInfo?.hasNextPage) {
  const next = await client.articles.list({ limit: 20, cursor: first.data.pageInfo.endCursor })
}
```

A cursor is valid only for the route that issued it, with the same filters, `fields` and `sorting`; one from an authenticated route, another entity or tenant, or one that was altered or has expired is refused with 400 ("restart from the first page"). `page` and `pageSize` are refused with 400 on a cursor list: use `limit`. Every page is a request against the route's rate limit. See [public reads](../spec/public-reads.md#cursors).

## Anonymous writes

Public access is read-only: anonymous writes are refused by design. For a public form, write your own handler outside the
framework routes and treat every request as hostile: rate-limit it, validate strictly, limit the body size, add a bot
check, fix the tenant on the server (never take it from the request), and write only to a table made for submissions that
your staff review before anything is copied elsewhere.
