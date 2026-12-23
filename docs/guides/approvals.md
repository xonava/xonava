# Approvals (maker-checker)

One person proposes a change, others approve it, and only then does it run. The change is an ordinary
[operation](create-an-operation.md): the proposal holds its validated input, not a diff, and applying runs that operation
again through the same validation, authorization, concurrency check, audit and transaction. Rules:
[specification](../spec/approvals.md).

## Declare the operation

An operation that declares `approval` can no longer be run directly. Only applying an approved proposal runs it.

```ts
export const setCreditLimit = createOperation<SetLimit, { creditLimit: number }>({
  key: "accounts.setCreditLimit",
  kind: "mutation",
  idempotency: { mode: "required" },
  atomicity: { kind: "standard", mode: "required" },
  authorization: {
    authorize: async ({ operation }) => ({
      allowed: true,
      plan: createUnrestrictedMutationPlan({ identity: operation.request!.identity, scope: operation.request!.scope, writableFields: new Set(["creditLimit"]) }),
    }),
  },
  audit: { action: "account.limit", resourceType: "account", auditGuarantee: "atomic", resolveResourceId: ({ input }) => input.accountId, extractNewValue: ({ input }) => ({ ...input }) },
  approval: {
    input: setLimitInput,
    definitionVersion: 1,
    expiresInMs: 7 * 24 * 60 * 60_000,
    requiredApprovals: ({ input }) => (input.creditLimit > 100_000 ? 2 : 1),
    // Read when proposing and again when applying. A different version refuses the apply.
    capture: async ({ input, operation }) => {
      const account = (await operation.persistence.repository<Account, string>(ACCOUNT).findById(input.accountId))!
      return { resourceType: "account", resourceId: account.id, version: account.version }
    },
    // Needed where the change commits as one atomic batch (D1): the batch itself compares the version.
    batchGuard: ({ target }) => [checkCommand({ entity: ACCOUNT, id: target.resourceId, expectedVersion: target.version as number })],
  },
  execute: async ({ operation, input }) => {
    const accounts = operation.persistence.repository<Account, string>(ACCOUNT)
    const account = (await accounts.findById(input.accountId))!
    await accounts.update(account.id, { creditLimit: input.creditLimit }, { optimisticConcurrency: { expectedVersion: account.version } })
    return { creditLimit: input.creditLimit }
  },
  atomicBatch: {
    commands: "semantic",
    prepare: ({ input }) => ({ commands: [updateCommand({ entity: ACCOUNT, id: input.accountId, values: { creditLimit: input.creditLimit } })], result: { creditLimit: input.creditLimit } }),
  },
}).definition
```

To also refuse every other write to an entity, declare it with `approval: "required"` and no generated write routes:
`defineEntity({ ..., approval: "required", routes: { create: false, update: false, delete: false } })`. Repository writes
and batch commands on it are then refused in any operation that is not applying a proposal. A provider your own code
holds outside an operation, and SQL an administrator runs, are not covered.

## Create the service

```ts
const approvals = createApprovalService({
  operations: [setCreditLimit],
  // One question per action: propose, approve, reject, withdraw, apply or read.
  authorize: ({ action, operation }) => (action === "approve" || action === "reject" ? mayDecide(operation.request!.identity.actor.id) : true),
  // The stored identity's rights as they are now, or null when it has none. Applying asks for the proposer and every approver.
  resolveRequest,
})
```

The proposer can never approve, whatever `authorize` answers. `approval.separationOfDuties` on the operation adds further
restrictions.

## Propose, approve, apply

```ts
const proposal = await approvals.propose(env("alice"), { operationKey: "accounts.setCreditLimit", input: { accountId: "acct-1", creditLimit: 250_000 } })
const reviewed = { approvalId: proposal.id, inputDigest: proposal.inputDigest }
await approvals.approve(env("bob"), reviewed)
await approvals.approve(env("carol"), { ...reviewed, reason: "Limit agreed with finance" })
const applied = await approvals.apply(env("alice"), reviewed)
```

`approve` never applies on its own. An approver sends the digest of the input they reviewed (`get` returns the input and
the digest). One `reject` closes the proposal; the proposer can `withdraw` it. Every record of one proposal in the audit
log carries its id as `metadata.approvalId` and `metadata.correlationId`.

## Store it

Apply migration `0018_approvals` (PostgreSQL), `0020_approvals` (MySQL) or `0019_approvals` (D1) and register the two
tables in the registry your provider uses:

```ts
const registry = registerPgApprovalEntities(new DrizzleEntityRegistry())
```

MySQL has `registerMySqlApprovalEntities`, D1 `registerD1ApprovalEntities`. On D1 the provider also needs
`mutationAssertionTable` (it is what rolls a batch back when a condition matches no row), and the operation needs
`batchGuard` and semantic commands. In tests, `createInMemoryApprovalProvider` from `@xonava/testing` needs no database.

## Serve it over HTTP

```ts
const { propose, approve, reject, withdraw, apply, get, list } = createApprovalHandlers(options)
```

Each handler has the steps of a write handler: session, CSRF, module admission (actions `propose`, `approve`, `reject`,
`withdraw`, `apply`, `read` on the module `approvals`), rate limit and `Idempotency-Key`. Give the normalization one route
binding per method, keyed `approvals.<method>`. `apply` answers with the proposal, not with the operation's result.
`createApprovalRouteContracts()` from `@xonava/adapters/openapi` documents the seven routes.

## Keep the tables small

```ts
const prune = approvalRetentionPrune(persistence, { olderThanMs: 90 * 24 * 60 * 60_000 })
```

Run it with `createRetentionRunner`, outside any operation and with the unscoped provider. It deletes closed and expired
proposals with their decisions, never a live one. Audit records stay.

## Sensitive inputs

An input with a credential-like key (a password, token or secret), or a field name that an entity listed in
`approval.writes` encrypts, is refused. Pass `fieldEncryption` to `createApprovalService` and the held input is sealed with
the tenant's key instead.
