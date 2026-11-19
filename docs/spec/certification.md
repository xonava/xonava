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

| Manifest fact | Required guarantee |
| --- | --- |
| atomicity `required`, a retry policy, or execution `transaction`/`retryable-transaction` | `transaction.interactive` (either transaction guarantee when an `atomicBatch` fallback is declared) |
| atomicity `atomic-batch` | `transaction.atomicBatch` |
| audit with `auditGuarantee: "atomic"` | `audit.atomic` |
| audit with `auditGuarantee: "durable"` | `audit.durableEventual` |
| `outbox.required` | `outbox.atomic` |
| route idempotency applicable and `required` | `idempotency.atomicCommitReceipt` |
| tenant-scoped route (fixed tenant scope or a resolver allowing tenant targets) and a `write` resource | `persistence.conditionalAuthorizedMutation` |

`persistence.conditionalVersionedMutation` is not derived: versioned entities are not part of the compiled plan, and optimistic
concurrency is enforced per write call.

The guarantee MUST be proven by a verified set of the adapter bound to the operation's `dataAccess.datasourceKey` (the plan datasource's
`adapter`, and `adapterBuildId` when it declares one). An operation with requirements and no `dataAccess` datasource, or one naming a
datasource outside the plan, is refused. The error lists `operationKey: missing proven <guarantee> on <adapter package>`.

## Production readiness

A plan compiled with `production: true` carries the readiness requirement `framework-certified-operations`. Only a passed
`createCertifiedOperationsStartupCheck(...)` passed to `readyAfterStartupChecks` satisfies it; it cannot be claimed through
`satisfiedReadiness` or declared by a definition. The runtime stays SEALED until the check passes.

Traceability: `packages/core/src/bootstrap/certifiedCapabilities.ts`, `@xonava/core/bootstrap`.
