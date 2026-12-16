# Serve your API docs and guard the contract

Two opt-in tools sit on top of `generateOpenApiDocument`: serving the document and a docs page from your server, and a check that fails CI when a change breaks the API contract without anyone declaring it.

## Serve the document and a docs page

Each HTTP adapter has one function that serves two routes: `<mount>/openapi.json` (the document) and `<mount>/` (a docs page). Nothing is served unless you call it, and it refuses to start without an explicit `access`:

| Adapter | Function |
|---|---|
| `@xonava/adapters/hono` | `createHonoApiDocsApp({ document, access })`, mounted with `app.route('/docs', ...)` |
| `@xonava/adapters/express` | `createExpressApiDocsRouter({ origin, document, access })`, mounted with `app.use('/docs', ...)` |
| `@xonava/adapters/fastify` | `fastifyApiDocsPlugin`, registered with `{ prefix: '/docs', origin, document, access }` |
| `@xonava/adapters/fetch` | `createFetchApiDocsHandler({ document, access, mount? })`; it answers 404 for other paths |
| `@xonava/adapters/next` | `createNextApiDocsRoutes({ document, access })`; export `docs.page.GET` from `app/docs/route.ts` and `docs.json.GET` from `app/docs/openapi.json/route.ts` |

```ts
import { generateOpenApiDocument } from '@xonava/adapters/openapi'
import { createHonoApiDocsApp } from '@xonava/adapters/hono'

const document = generateOpenApiDocument(compiled, { title: 'Shop API', version: '1.0.0', securitySchemes })

app.route('/docs', createHonoApiDocsApp({
  document,
  // The same check your API applies; return exactly true to admit the request.
  access: { authenticate: async request => (await resolveSession(request)) !== null },
}))
```

### Who may read the docs

`access` has no default. Pick one:

- `{ authenticate }` requires the caller to authenticate as for the API. The function receives the `Request`; anything other than `true` answers 401 with the framework's error body, and nothing of the document is sent. An error you throw is answered as the API answers it.
- `{ public: true }` lets anyone read the document and page. Use it only when the contract is meant to be public.

Neither, both, or a malformed value is a `ConfigurationError` when the handlers are built.

### What the page loads and which headers it sets

The page is one self-contained HTML document rendered from the document you pass, with one inline stylesheet. It has no script and loads no font, image, frame or other third-party asset, and every value from the document is HTML-escaped. If you want an interactive renderer (Swagger UI, Redoc, Scalar), serve `openapi.json` and host that tool yourself.

Both routes send `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Resource-Policy: same-origin` and a `Content-Security-Policy` of `default-src 'none'` (the page adds `style-src 'unsafe-inline'`), with `frame-ancestors 'none'`. The document is copied when the handlers are created, so what is served is fixed until you restart or rebuild them. Only `GET` and `HEAD` are answered; other methods get 405.

## Guard the contract in CI

`diffOpenApiDocuments(base, next)` from `@xonava/adapters/openapi` compares two documents and returns every change as `breaking` or `additive`, in a fixed order. `formatOpenApiDiff` prints it, one line per change.

| Breaking | Additive |
|---|---|
| a path, operation, response, response header, parameter or property removed | a path, operation or response added |
| a request field or parameter made required, or added as required | an optional request field, parameter or body added |
| a request type narrowed; a response type widened | a request type widened; a response type narrowed |
| a request enum value removed; a response enum value added | a request enum value added; a response enum value removed |
| security added to an operation, or an accepted alternative removed | security removed, or an alternative added |
| a request constraint tightened (length, bounds, pattern, format), a response one loosened | the reverse |
| a response property that was always present may now be absent | a response property added or now always present |

The same edit can be breaking in a request and safe in a response, so the comparison tracks the direction. Descriptions, examples, `info` and unused components are ignored. A schema keyword the comparison does not understand that changed is reported as breaking, so an unknown change fails closed.

The repository runs it as `npm run verify:openapi` (part of `npm run verify` and the CI workflow). It generates the document of a fixture application and requires it to equal `docs/governance/openapi-baseline.json`. A change to what the framework generates fails with the list of changes, breaking ones marked. When the change is intended, run `node scripts/verification/verifyOpenApiBaseline.mjs --update-baseline` and commit the new baseline: the diff of that file in the pull request is the declaration, and a reviewer reads it. You can use the same function in your own application's CI against a baseline of your generated document.
