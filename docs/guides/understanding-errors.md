# Understand errors

Catch `FrameworkCoreError` at a trusted integration boundary and inspect stable code/category/retryability/safe metadata. Do not serialize `details`, internal cause, stack, `message` or `remedy` to an untrusted client. Authorization/not-found mapping must avoid existence leaks. Retry only when the canonical error says retryable and the operation is idempotent or safely replayable. HTTP mapping belongs to `@xonava/adapters/http`; other transports map the same canonical identity independently.

## Refusals that say what to change

Core refuses anything it cannot prove: a definition that is incomplete, a capability a provider does not have, a read it cannot prove consistent, an effect it cannot run safely. These refusals are for the developer or operator who composes the runtime, so each one says three things:

1. **What** was refused (the entity, operation, datasource or option, by its configured name).
2. **Why** it was refused (the guarantee that would be lost).
3. **Fix**: the change that resolves it, in a final `Fix: <change>.` clause.

```text
Entity "invoice" enables update or delete routes but declares no version field. Optimistic concurrency is mandatory for mutating routes. Fix: declare entity.versionField or optimisticConcurrency.versionField as a numeric field, or disable the update and delete routes.
```

The text after `Fix:` is also available as `error.remedy` (absent when the message has none), so a CLI, a log pipeline or an editor integration can show the change on its own line. `remedy` is for developers and operators like `message`; it is not a public response field.

A short constraint on an argument may be one sentence in the form "X must be Y" or "X requires Y": it names the subject and the change in one clause and needs no `Fix:`.

### What refusal messages never contain

Messages name configuration (entity, operation, datasource, field and option names), never request data. They do not interpolate secrets, tokens, tenant identifiers, row values or another tenant's identifiers, and the tenant, authorization and not-found outcomes an end user can trigger keep their fixed safe text. The verification below fails when a refusal interpolates an expression that looks like a tenant identifier, token, secret or credential.

### Which errors follow the rule

The rule applies to errors a developer or operator fixes by changing code, configuration or a call: `ConfigurationError` (and `ReadConsistencyUnprovableError`), `InvalidPolicyConfigurationError`, `UnsupportedCapabilityError`, `RuntimeCapabilityError`, `TenantScopeViolationError`, `TransactionUnavailableError`, the audit and outbox sink errors, `UntypedEffectError`, `EffectNotDeferrableError`, the workflow definition, version and child errors, `PolicyValidationError`, `DurableExecutionAuthorityError`, `CrudClientMisuseError`, `UsageError` and `D1BatchLimitExceededError`. Outcomes of a request, claim or job (forbidden, not found, conflict, validation of end-user input, timeout, stale claim, job and cache errors) keep fixed, data-free messages and are listed as outcomes in `scripts/verification/refusalMessages.mjs`.

### How it is enforced

`npm run verify` runs `verify:refusals`, which parses every `new <Error>(...)` in `packages/core/src`, `packages/adapters/src` and `packages/testing/src` and fails when a refusal has no `Fix:` clause (or a one-sentence requirement), names too little before it, interpolates a sensitive-looking value, or belongs to an error class that is classified neither as a refusal nor as an outcome. `scripts/verification/refusalMessageBaseline.json` lists legacy messages the check tolerates; it is empty, so every refusal must comply, and `node scripts/verification/verifyRefusalMessages.mjs --update-baseline` can only remove entries. A same-file helper that throws its parameter (`fail(message)`) is checked at its call sites, and a message that forwards another error's `.message` is not re-checked. To add an error class, add it to `REFUSAL_CLASSES` or `OUTCOME_CLASSES` in `scripts/verification/refusalMessages.mjs`.

## Seeing the original error

`reportError` belongs to a framework adapter (Hono, Fetch, Next.js, Express, Fastify). A handler you call directly has no
reporter: wrap it with an adapter, for example the Fetch one.

```ts
const reported = createFetchHandler(handler, { ...options, reportError: (error) => console.error(error) })
```
