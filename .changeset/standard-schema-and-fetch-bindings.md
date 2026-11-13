---
"@xonava/core": patch
"@xonava/adapters": patch
---

Validation schemas can be any [Standard Schema](https://standardschema.dev) v1, such as Valibot, ArkType or Effect Schema, besides Zod-style schemas. `defineEntity`, `createFrameworkWriteHandler` and `parseJsonBodySafely` accept them; `toValidationSchema` in `@xonava/core/domain` adapts them, and a failure throws the new `SchemaValidationError`, which every HTTP adapter answers like a Zod failure (400 `VALIDATION_ERROR` with issue details). Schemas with `parse` and `parseAsync`, including Zod, are used unchanged. Path parameter and query schemas must validate synchronously.

New `@xonava/adapters/fetch` binds `CRUD()` handlers to plain Fetch runtimes (Bun, Deno, Cloudflare Workers) with `createFetchCrudRouter` and `createFetchHandler`, and new `@xonava/adapters/next` binds them to Next.js App Router route files with `createNextCrudRoutes` and `createNextRouteHandler`. Neither imports a framework. Both run the same shared and fuzz suites as the Express, Fastify and Hono bindings.
