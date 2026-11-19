# Core usage

Core capabilities do not require a global container. Supply the contract implementation required by the capability.

```ts
import { CacheService, type CacheAdapter } from "@xonava/core/cache";

declare const adapter: CacheAdapter;
const cache = new CacheService({ adapter, defaultTtlMs: 30_000 });
await cache.set("account:42", { enabled: true });
const account = await cache.get<{ enabled: boolean }>("account:42");
```

```ts
import { checkRateLimit, type AtomicRateLimitStore } from "@xonava/core/rate-limit";

declare const store: AtomicRateLimitStore;
const decision = await checkRateLimit({
  store, key: "tenant:t1:user:u1", limit: 100, windowMs: 60_000,
});
```

The examples are mirrored by compile-checked documentation tests.

## Read-model execution

`executeReadModel` applies one read-wide deadline. Callers may provide an absolute `deadline`, a bounded `timeoutMs`, or both (the earlier wins). If neither is provided, Core uses `DEFAULT_READ_MODEL_TIMEOUT_MS`; all executions are capped by `MAX_READ_MODEL_TIMEOUT_MS`. The effective deadline, clock, and one shared child `AbortSignal` are passed to every source executor.

Caller cancellation and deadline expiry always terminate the whole read, regardless of the partial-source failure policy. Ordinary provider rejection still follows that policy. Core removes its parent listener and timer when execution settles and observes providers that settle late, so they cannot cause unhandled rejections. JavaScript cannot forcibly stop an executor that ignores its signal; after termination Core stops waiting for it and does not process its eventual result.

Definitions are capped by the exported source, join, source-row, and output-row ceilings. Join execution builds a right-side index and also enforces `MAX_READ_MODEL_INDEXED_ROWS`. Join keys preserve strict-equality behavior: nullish and `NaN` keys do not match, while object keys match by identity.

## Certified capabilities

Refuse to start an operation on an adapter that has not proven the guarantees the operation needs (spec:
[certification](../spec/certification.md)). Pin the digest of each adapter build's certificate set in your deployment
configuration, not in the document.

```ts
import { assertCertifiedOperations, createCertifiedOperationsStartupCheck, verifyCertificateSet } from "@xonava/core/bootstrap"
import { ADAPTER_BUILD_ID, ADAPTER_PACKAGE_NAME } from "@xonava/adapters/drizzle-pg-build"
import pgCertificate from "@xonava/adapters/pg-certificate" with { type: "json" }

const pg = verifyCertificateSet(pgCertificate, {
  pinnedSha256: env.PG_CERTIFICATE_SHA256,            // canonicalSha256Hex(set), from the release's certificate-digests.json
  expectedAdapter: { packageName: ADAPTER_PACKAGE_NAME, adapterBuildId: ADAPTER_BUILD_ID },
  frameworkVersion: FRAMEWORK_VERSION,
})

const plan = compileFramework(registry, { frameworkVersion, sourceRevision, production: true, certificateSets: [pg] })
await runtime.readyAfterStartupChecks({
  startupChecks: [schemaCheck, createCertifiedOperationsStartupCheck({ plan, operations, entities, certificateSets: [pg] })],
})
```

The built-in PostgreSQL, MySQL and D1 sets ship as `@xonava/adapters/pg-certificate`, `mysql-certificate` and `d1-certificate`,
with their build ids at `@xonava/adapters/drizzle-<dialect>-build`. The datasource names the same package and build id
(`adapter: ADAPTER_PACKAGE_NAME`, `adapterBuildId: ADAPTER_BUILD_ID`). The spec describes how the pins are produced and what
the built-in proof does and does not cover: [certification, built-in certificates](../spec/certification.md#built-in-certificates).

`assertCertifiedOperations` can also be called directly. Required guarantees are derived from the invariant manifest; the
mapping is `GUARANTEE_DERIVATION_RULES`. Each operation that needs a guarantee must declare `dataAccess` so its datasource,
and so its adapter, is known. A write from an operation that no route binds (a job or workflow step) is treated as tenant data and needs `persistence.conditionalAuthorizedMutation`. Pass `entities` (your runtime entity descriptors): a write resource on an entity with a
`versionField` requires `persistence.conditionalVersionedMutation`, and a write resource without a descriptor is refused.
