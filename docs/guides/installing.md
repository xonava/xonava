# Installing the packages

Xonava's packages are open source (MIT) and published to npmjs.org with provenance.

| Package | Contains | Peer dependencies |
| --- | --- | --- |
| `@xonava/core` | Zero-dependency framework core | none |
| `@xonava/adapters` | PostgreSQL, MySQL and D1 persistence, HTTP bindings, cache and storage | the ones you use, from the list below |
| `@xonava/testing` | Conformance contracts and test kit for adapters | `vitest` |

## 1. Install

The packages are published to [npmjs.org](https://www.npmjs.com/org/xonava) under the MIT licence, with provenance. No token and no `.npmrc` are needed:

```sh
npm install --save-exact @xonava/core @xonava/adapters
```

Xonava is experimental (`0.x`): pin exact versions, as `--save-exact` does.

## 2. Install the peer dependencies

`@xonava/adapters` declares its database drivers and HTTP frameworks as optional peer dependencies. Install only the
ones you use, at the versions in the adapters' `package.json`:

| You use | Install |
| --- | --- |
| `@xonava/adapters/drizzle-pg` | `drizzle-orm pg @types/pg` |
| `@xonava/adapters/drizzle-mysql` | `drizzle-orm mysql2` |
| `@xonava/adapters/drizzle-d1` | `drizzle-orm` |
| `@xonava/adapters/libsql` | `drizzle-orm @libsql/client` |
| `@xonava/adapters/express` | `express @types/express` |
| `@xonava/adapters/fastify` | `fastify` |
| `@xonava/adapters/hono` | `hono` (4 or 5) |
| `@xonava/testing` | `vitest` |

For example: `npm install drizzle-orm pg @types/pg`.

## Certificates

`@xonava/adapters` ships guarantee certificate sets for PostgreSQL, MySQL and D1 under
`@xonava/adapters/pg-certificate`, `@xonava/adapters/mysql-certificate` and `@xonava/adapters/d1-certificate`. Each
set is built and verified by the release check for one exact adapter build; see [release checks](release-checks.md).

## Related

- [Getting started](getting-started.md) for the first application.
- [Release checks](release-checks.md#publishing) for how packages are published to npmjs.org.
