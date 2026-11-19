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
