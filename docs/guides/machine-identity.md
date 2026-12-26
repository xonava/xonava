# Machine identity: service accounts and API keys

A service account is a program's own principal, in one tenant or on the platform. It holds API keys. A key acts as its
account, never as a person, and can only do what **both** your policies allow the account **and** the key's scopes name.
The rules are in [the specification](../spec/machine-identity.md).

## 1. Create the tables

Apply the `machine_identity` migration (PostgreSQL `0019`, MySQL `0021`, D1 `0020`), register the three tables with
`registerMachineIdentityEntities(registry, tables)` from your Drizzle adapter, and build the store:
`createMachineIdentityStore(provider)`. Tests use `createInMemoryMachineIdentityStore()` from `@xonava/testing`.

## 2. Configure the module

```ts
export function machineIdentityFor(store: MachineIdentityStore) {
  return createMachineIdentity({
    store,
    environment: { runtimeCapabilities: { deferredExecution: true, cache: false }, services: createOperationServices() },
    // Your decision for every management action, `scope.grant` included. Only `true` admits.
    authorize: ({ request }) => request.identity.subject.id === "admin",
    // What a key may be scoped to. A scope outside this catalog is refused when the key is issued.
    scopes: { operations: ["reports.export"], entities: { invoices: ["read"] } },
  })
}
```

`environment` is optional. Without it the module uses the system clock, random ids and no telemetry. In a program without routes,
make the `RequestContext` with `createCallerContext({ scope, principal })`: see
[use one domain with a database](use-one-domain-with-a-database.md#service-accounts-and-api-keys).

## 3. Issue a key

Management methods run as operations: authorized, audited, tenant-isolated, and idempotent when you pass
`idempotencyKey`. The full key is returned once. A replay answers the metadata with `secretAlreadyShown: true` and no
secret: revoke that key and issue another if the first answer was lost.

```ts
export async function issueExporterKey(identity: ReturnType<typeof machineIdentityFor>, admin: RequestContext) {
  const account = await identity.createAccount(admin, { name: "nightly-export", owner: "finance" })
  const issued = await identity.createKey(admin, { accountId: account.id, scopes: ["entity:invoices:read"] })
  return { account, keyId: issued.key.keyId, apiKey: issued.secret!.reveal() } // the only time it is readable
}
```

## 4. Authenticate requests

The resolver reads `Authorization: Bearer` only, never the query string. A bad key is a 401 and does not fall back to
another login; pass `fallback` for your cookie or token sessions. Outside HTTP call `identity.authenticate(key)`.

```ts
export function machineIdentityHttp(
  identity: ReturnType<typeof machineIdentityFor>,
  resolveContext: (request: Request) => Promise<RequestContext>,
  assertValidCsrf: (request: Request) => void,
) {
  return {
    // `normalization.resolveTrustedSession` of your CRUD, write and custom handlers.
    resolveTrustedSession: createApiKeySessionResolver(identity),
    handlers: createMachineIdentityHandlers({ machineIdentity: identity, resolveContext, assertValidCsrf }),
    securitySchemes: { apiKey: API_KEY_SECURITY_SCHEME },
  }
}
```

The handlers are `createAccount`, `listAccounts`, `setAccountStatus`, `createKey`, `listKeys`, `rotateKey` and
`revokeKey`; you choose the paths. `createKey` and `rotateKey` require an `Idempotency-Key` header. Put the security
scheme in your OpenAPI `securitySchemes`. For typed calls, pass `createMachineIdentityRouteContracts()` (`@xonava/adapters/openapi`)
to `createOperationClient`.

## 5. Jobs and workflows

Work a key enqueues carries the key's restriction. Give the dispatchers
`authorityRevalidator: identity.authorityRevalidator(hostRevalidator)`: before each run it asks whether the key is
still live. Without it, work enqueued by a key does not run. For
[bulk import and export](bulk-import-export.md) see the guide there.

## 6. Rotate, revoke, prune

`rotateKey(context, { keyId, overlapMs })` issues a successor; the old key lives for the overlap (none by default, 24
hours at most unless configured). `revokeKey` takes effect on the next request; after a leak pass
`includeSuccessors: true`. Run `identity.pruneKeys({ olderThanMs, limit })` from a trusted maintenance task to delete
long-expired and revoked keys.

## What you still decide

- Scopes are enforced where the framework authorizes: operations and framework CRUD handlers. A custom route or job
  that reads a repository directly must check for itself (`assertIdentityAllowsOperation` / `assertIdentityAllowsAction`
  from `@xonava/core/domain`).
- Account `attributes` are returned by `authenticate`; resolve them in your policies by `actor.id`.
- Rate limiting of failed authentication belongs to your [rate limit](../spec/rate-limit.md).
