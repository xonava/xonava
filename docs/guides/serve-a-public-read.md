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
