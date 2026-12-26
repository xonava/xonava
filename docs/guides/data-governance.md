# Data governance

`@xonava/core/governance` gives mechanisms for retention, legal holds, and export and erasure of one subject's data. It does
not make an application compliant with any law; see [what it does not reach](../KNOWN-LIMITATIONS.md#data-governance-011).

## Set up

Apply the data governance migration ([upgrading](upgrading.md#upgrading-to-0110-from-010x)). Then declare on each entity
that holds a subject's data:

```ts
defineEntity({
  // ...
  governance: {
    subject: { type: "customer", field: "customerId" },
    retention: { after: "closedAt", days: 365, action: "delete" },
    personalFields: { email: { fixed: "removed" }, note: "null", diagnosis: "destroy-key", customerId: "delete" },
  },
})
```

A confidential or restricted field on an entity with a subject must have an action. `"delete"` removes the row (a row that a
foreign key still references is anonymized instead), `"null"` and `{ fixed }` overwrite the value, and `"destroy-key"`
needs an encrypted field and `withSubjectKeys`.

## Holds and keys (executed example)

This is [`governanceGuide.test.ts`](../../packages/testing/tests/governanceGuide.test.ts), which the test suite runs:

```ts
it("runs the data governance guide example", async () => {
  const backing = createInMemoryApprovalProvider()
  const provider = backing.persistence as SemanticAtomicBatchProvider
  const holds = createInMemoryLegalHoldStore(provider)
  const management = createGovernanceManagement({
    provider, holds, requests: createInMemoryGovernanceRequestStore(provider),
    environment: { ...governanceEnvironment(), auditSinkFactory: backing.auditSinkFactory },
    authorize: ({ request }) => request.identity.actor.id === "privacy-officer",
  })
  const officer = governanceRequestContext("privacy-officer", "acme") // your application's RequestContext
  await management.placeHold(officer, { target: { kind: "subject", subjectType: "customer", subjectId: "c-1" }, reason: "open dispute 17" })
  expect(await holds.active("acme")).toHaveLength(1)
  expect(backing.audit().map((record) => record.action)).toEqual(["governance.hold.place"])
  await expect(management.listHolds(governanceRequestContext("someone-else", "acme"))).rejects.toThrow(/not allowed/i)

  const material = new Uint8Array(32).fill(1) // use createSecretFieldKeys in an application
  const fieldKey = { id: "v1", material }
  const keys = createSubjectKeys(createInMemorySubjectKeyStore(), { currentKey: async () => fieldKey, keyById: async () => fieldKey })
  const subject = { tenantId: "acme", subjectType: "customer", subjectId: "c-1" }
  const sealed = await keys.encrypt(subject, "diagnosis")
  expect(await keys.decrypt(subject, sealed)).toBe("diagnosis")
  await keys.destroy(subject)
  expect(await keys.decrypt(subject, sealed)).toBe(ERASED)
  await expect(keys.encrypt(subject, "again")).rejects.toThrow(/destroyed/)
})
```

Every management method is an operation with the key `xonava.governance.<action>`: it needs a tenant-scoped
`RequestContext`, your `authorize` must return `true`, and the hold or request row commits together with its audit record.
On a database, register the tables with `registerPgGovernanceEntities(registry, tables)` (or the `MySql` / `D1` form) on a
provider that has an audit table (on D1 also a `mutationAssertionTable`, so a release that matches no hold rolls back), and use the drizzle stores (`createDrizzlePgLegalHoldStore`, `createDrizzlePgGovernanceRequestStore`,
`createDrizzlePgSubjectKeyStore`, and their `MySql` and `D1` forms) with the framework tables.

## Retention

`createBusinessRetentionPrunes({ entities, persistence, holds, tenants, audit })` returns one prune per entity with
`retention`, for `createRetentionRunner`. `persistence(tenantId)` must be tenant-scoped. `count` is the dry run.

## Export and erasure

A request made through `management.requestExport` or `requestErasure` only records what was authorized. Run it from a job:

- `createSubjectExport({ entities, persistence, requests, objects }).run(tenantId, requestId, view)` writes NDJSON parts and
  `manifest.json` (counts, SHA-256 per part, exclusions). `view(entity, row)` applies the caller's access rules and masking;
  only a request authorized with `governance.export.full` runs without it. Call `expire` after `expiresAt`.
- `createSubjectErasure({ entities, persistence, holds, requests, scrubber, objects, keys, invalidate, audit }).run(tenantId, requestId)`
  works in batches of 20 and resumes after a crash. The request ends `completed`, `blocked` (a hold) or `failed`; run it
  again after releasing the hold or fixing the cause. Its progress holds counts only.

`createDrizzlePgGovernanceScrubber(db, tables, { auditKeyring })` removes the subject's values from audit records (the chain
still verifies), outbox, idempotency and job payloads, temporal history, approval proposals, webhook delivery bodies and the actor columns of service accounts and API keys. An
open proposal of the subject is closed as rejected, so it can never be applied (if your approval service has `fieldEncryption`, pass the same one to the scrubber: a sealed input can be searched only opened, and without it an erasure fails while such a proposal is open); a pending delivery that names the subject is
skipped, so it is never sent. For `tables`, pass `pgGovernanceScrubTables(schema)` (or the MySQL or D1 one) with your framework
schema. The scrubber reads which [domains](persistence-setup.md#choose-the-domains-you-need) the database records and scrubs exactly those; a recorded domain whose table you leave out makes the erasure fail.

## Holds

A hold targets the tenant, an entity, one row (`resource`) or a subject. It stops the repository's deletes of governed
entities (`LegalHoldError`), retention, erasure and every framework prune. Pass `holds` to `approvalRetentionPrune`.

## HTTP and OpenAPI

`createGovernanceHandlers({ management, resolveContext, assertValidCsrf, reportError })` (`@xonava/adapters/http`) returns
`listHolds`, `placeHold`, `releaseHold`, `requestExport`, `requestErasure` and `getRequest`; you route them. Bodies are
limited to 16 KB, every answer is `Cache-Control: no-store`, and the working progress of a request is never sent: an export
names its files and an erasure its report. `createGovernanceRouteContracts()` (`@xonava/adapters/openapi`) describes them for
`generateOpenApiDocument`; pass them to `createOperationClient` for typed calls such as `client.requestErasure({ body })`.
