# Certified capabilities

## Scope and requirements

An operation that relies on a guarantee (a transaction, an outbox, tenant predicates, an idempotency receipt, an atomic audit
record) MUST NOT start on a datasource whose adapter has no verified, proven certification of that guarantee. Providers MUST NOT be
trusted for their own claims (`execution: { status: "proven", evidence: "<path>" }` is a self-declaration and proves nothing).

## Certificate set

Proof is one JSON document per adapter build:

```json
{
  "schema": "framework.guarantee-certificate-set",
  "schemaVersion": 1,
  "adapter": { "packageName": "...", "packageVersion": "...", "adapterBuildId": "..." },
  "frameworkVersion": "...",
  "frameworkSourceRevision": "...",
  "certifications": [ /* GuaranteeCertificationV1, one per guarantee */ ]
}
```

Every certification's `adapter` MUST equal the set's adapter, and a proven certification's evidence MUST bind to the set's
`frameworkVersion` and `frameworkSourceRevision`, not to the application's source revision. A guarantee MUST appear at most once.
Only `proven` satisfies a requirement; `experimental`, `unsupported` and a missing guarantee never do.

## Trust root

The deployer pins `canonicalSha256Hex(set)` (RFC 8785 canonical JSON, SHA-256). `verifyCertificateSet(set, { pinnedSha256, expectedAdapter, frameworkVersion })`
recomputes it (no Node-only API, so it runs on Cloudflare Workers) and MUST NOT trust a digest stored inside the document. It
returns a deep-frozen set branded as verified; a copy, a JSON round trip or a cast is not one. Failures are `ConfigurationError`s that
name the adapter package and the failed check (for example `certificate digest mismatch`) and never document values.

## Requirement derivation

`assertCertifiedOperations({ plan, operations, certificateSets })` compiles the invariant manifest and derives the required
guarantees per operation (`GUARANTEE_DERIVATION_RULES`):

| Manifest fact | Required guarantee | Proven on |
| --- | --- | --- |
| atomicity `required` (a retry policy or an execution mode only validate with it) | `transaction.interactive` (either transaction guarantee when an `atomicBatch` fallback is declared) | operation datasource |
| atomicity `atomic-batch` | `transaction.atomicBatch` | operation datasource |
| audit with `auditGuarantee: "atomic"` | `audit.atomic` | operation datasource |
| audit with `auditGuarantee: "durable"` | `audit.durableEventual` | operation datasource |
| `outbox.required` | `outbox.atomic` | operation datasource |
| route idempotency applicable and `required` | `idempotency.atomicCommitReceipt` | operation datasource |
| tenant-scoped route (fixed tenant scope or a resolver allowing tenant targets), or an operation no route binds, and a `write` resource | `persistence.conditionalAuthorizedMutation` | the resource's datasource (`source`, else the operation's) |
| `write` resource of kind `entity` whose runtime entity descriptor has a `versionField` | `persistence.conditionalVersionedMutation` | the resource's datasource (`source`, else the operation's) |

An operation no route binds (called from a job, workflow or consumer) has no scope known at compile time, so any `write` resource on it requires `persistence.conditionalAuthorizedMutation` (fail closed); read-only unbound operations require nothing for it.

`assertCertifiedOperations` takes the runtime `entities` (the entity descriptors the repositories are built from). An `entity` write
resource is matched to a descriptor by `resource.key === descriptor.name`; a write resource that names no descriptor, or two
descriptors with one name, is a configuration error (fail closed). `audit.durableEventual` is required for durable audit so that a
durable-audit operation also cannot start on an uncertified adapter.

Each guarantee MUST be proven by a verified set of the adapter bound to the datasource named in the last column (the plan datasource's
`adapter`, and `adapterBuildId` when it declares one); every datasource an operation touches through a requirement must prove it. An operation with requirements and no `dataAccess` datasource, or one naming a
datasource outside the plan, is refused. The error lists `operationKey: missing proven <guarantee> on <adapter package>`.

## Production readiness

A plan compiled with `production: true` carries the readiness requirement `framework-certified-operations`. Only a passed
`createCertifiedOperationsStartupCheck(...)` passed to `readyAfterStartupChecks` satisfies it; it cannot be claimed through
`satisfiedReadiness` or declared by a definition. The runtime stays SEALED until the check passes.

Traceability: `packages/core/src/bootstrap/certifiedCapabilities.ts`, `@xonava/core/bootstrap`.

## Compile-time requirements

`compileFramework({ certificateSets })` takes verified sets (brand-checked; each set's framework version MUST equal `frameworkVersion`)
and they satisfy `definition.requiredGuarantees`: a definition with a `datasourceKey` needs a proven certification from the set of that
datasource's adapter (and build, when the datasource names one); a definition without a datasource is satisfied when any set proves
the guarantee. `options.certifications` with `evidenceArtifactDigests` is deprecated (removed in 0.5.0): it binds evidence to the
application source revision, which a shipped certificate cannot match.

## Built-in certificates

The built-in adapters ship their certificate sets in the package, one per adapter build:

| Adapter | Datasource `adapter` (package name) | Certificate set | Build id and package name |
| --- | --- | --- | --- |
| PostgreSQL | `@xonava/adapters/drizzle-pg` | `@xonava/adapters/pg-certificate` | `@xonava/adapters/drizzle-pg-build` |
| MySQL | `@xonava/adapters/drizzle-mysql` | `@xonava/adapters/mysql-certificate` | `@xonava/adapters/drizzle-mysql-build` |
| D1 | `@xonava/adapters/drizzle-d1` | `@xonava/adapters/d1-certificate` | `@xonava/adapters/drizzle-d1-build` |

The certificate's `adapter.packageName` is the string a datasource names as `adapter`, and its `adapterBuildId` is the id
the datasource pins as `adapterBuildId`. The `*-build` module exports `ADAPTER_PACKAGE_NAME`, `ADAPTER_PACKAGE_VERSION` and
`ADAPTER_BUILD_ID` for the installed build.

**Build id.** `adapterBuildId` is a SHA-256 over the adapter's files in `dist/`: the relative-import closure of its entry
modules (`drizzle-<dialect>/index` and `drizzle-<dialect>/schema/index`), each module's `.js` and `.d.ts`, plus every file
under the adapter's shipped `migrations/<dialect>/`. The digest is over sorted POSIX paths and bytes, prefixed with the
domain string and the package name. The generated `buildId.js` and the certificate files are excluded. It is computed by
`scripts/certification/adapterBuild.mjs` after the build and is deterministic across machines that build the same sources.
It does not cover `@xonava/core`: the set's `frameworkVersion` and `frameworkSourceRevision` bind that.

**Pin.** The release check prints one pin per set and writes it to `.release-check/<run ID>/certificate-digests.json`
(`sets.<adapter>.pinnedSha256`, and the build id and certificate path beside it). The pin is `canonicalSha256Hex(set)`, the
value `verifyCertificateSet` recomputes. Copy it from the release notes or that file into your deployment configuration.

**Emission.** `scripts/certification/emitCertificateSets.mjs` (run by `scripts/verification/runReleaseCheck.mjs` after the
release summary) builds each set from the release summary and each adapter's proven guarantee evidence. It re-hashes the
evidence against the summary, requires a proven record for every guarantee `V1_REQUIRED_GUARANTEES` names for the engine,
requires the evidence to state its environment, and refuses the whole run on any gap, stale build or dirty checkout. It
states `topology`, `failureBehavior` and `migration` from `scripts/certification/adapterProfiles.mjs` and the shipped
migration ids. Each set is checked with `verifyCertificateSet` before it is written. Evidence paths in a certification are
relative to the run directory (`artifacts/framework-conformance/<run ID>/`).

**Limits of the built-in proof.** The conformance suites drive the database with their own SQL against the reference schema.
They do not call the adapter's code, so a built-in certificate currently shows what the engine does for the SQL the adapter
relies on, not that every adapter code path does so. See [known limitations](../KNOWN-LIMITATIONS.md#certification-scope).
A deployer that needs proof of the adapter code must not treat the built-in sets as that proof until the suites exercise it.

Startup example (PostgreSQL; the pin comes from the release's `certificate-digests.json`):

```ts
import { assertCertifiedOperations, createCertifiedOperationsStartupCheck, verifyCertificateSet } from "@xonava/core/bootstrap"
import { ADAPTER_BUILD_ID, ADAPTER_PACKAGE_NAME } from "@xonava/adapters/drizzle-pg-build"
import pgCertificate from "@xonava/adapters/pg-certificate" with { type: "json" }

const pg = verifyCertificateSet(pgCertificate, {
  pinnedSha256: env.PG_CERTIFICATE_SHA256,
  expectedAdapter: { packageName: ADAPTER_PACKAGE_NAME, adapterBuildId: ADAPTER_BUILD_ID },
  frameworkVersion: FRAMEWORK_VERSION,
})
```

The datasource binds the same identity: `registry.register({ kind: "datasource", key: "primary", adapter: ADAPTER_PACKAGE_NAME, adapterBuildId: ADAPTER_BUILD_ID, capabilities: [...] })`.
