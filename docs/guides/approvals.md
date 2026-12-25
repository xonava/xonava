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
  // The stored identity as it is now: { request, enforceAbac, authorizationFactRevalidator? }, or null when it has no
  // rights left. `enforceAbac: null` says the application uses no attribute policies; leaving it out is refused.
  resolveIdentity,
})
```

`resolveIdentity` is where the held change gets its rights. Applying runs the operation as the proposer, with the
proposer's request, `enforceAbac` and `authorizationFactRevalidator`, and asks each approver's policies again with theirs.
Nothing bound to the person who calls `apply` reaches either check. An application with attribute policies returns an
enforcer built for that identity (and `operationKey`):

```ts
return {
  request,
  enforceAbac: { enforce: (action, record, changedFields) => authorizer.assertWrite({ action, record, ...(changedFields ? { changedFields } : {}) }) },
}
```

Answering `enforceAbac: null` while the caller of `apply` carries an enforcer is refused. The HTTP handlers always give
the caller one, so an application served by them returns an enforcer.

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

When a counted approver loses the right to approve (removed, suspended, or their policy withdrawn), the proposal cannot
be applied, and one decision per person means nobody can replace theirs in it. Withdraw it and propose the change again.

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
`createApprovalRouteContracts()` from `@xonava/adapters/openapi` documents the seven routes, and `createOperationClient` calls them
with typed input and output.

While proposing, the held operation's `authorize` sees the caller's own enforcer, which over HTTP is built from the
policies of the module `approvals`: allow there what that `authorize` enforces. Applying uses `resolveIdentity`'s.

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

## Proposals made with API keys

A [service account key](machine-identity.md) may propose, approve and apply only what its scopes name: the held operation
and `operation:xonava.approvals.propose`, `.approve` or `.apply`. The stored proposer keeps the key's restriction, so the
held operation runs under it whoever applies.

Give the approval service `authorityRevalidator: identity.authorityRevalidator()`. Apply asks it about every key that
proposed or approved, and refuses when the key is revoked or expired or the account disabled; without it such a proposal
is never applied.

In `resolveIdentity`, a stored identity whose `actor.kind` is `"service"` is a service account (`actor.id`). Build the
request context from that identity as it is given: an answer without its restriction is refused. Resolve `enforceAbac`
from the account's attributes, and answer `null` when you no longer allow the account.

## Live clients

Pass `live`, `getCacheAdapter` and `liveEntities` to `createApprovalHandlers`, and an applied proposal retires the cached answers of
its target's entity and signals [live clients](live-updates.md#7-entities). `liveEntities` maps the `resourceType` that `capture`
answers to the entity definition. Without it, an applied proposal leaves cached lists and records of that entity as they are until
they expire, unless your operation retires them itself (`invalidateEntityCache`).
