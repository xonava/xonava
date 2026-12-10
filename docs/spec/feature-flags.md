# Feature flags

## Scope and requirements

A feature fact evaluates a named feature from trusted subject/scope/context. Values are exactly boolean, string, or finite number. Context contains trusted execution scope, OPTIONAL principal identity/kind, and OPTIONAL scalar string/number/boolean attributes.

A returned fact has a non-empty key equal to the requested key, typed value, OPTIONAL variant, non-empty reason, valid evaluation timestamp, and OPTIONAL valid expiry strictly later than evaluation. Core structural validation proves timestamp validity and ordering (`expiresAt > evaluatedAt`); it does not decide freshness against wall-clock time. A provider or evaluator MUST compare `expiresAt` with its trusted current clock and MUST reevaluate a stale fact rather than return it as current. Validation MUST return an immutable defensive fact. Evaluation MUST declare absence/default behavior and MUST be deterministic for the same provider state/context. Feature facts MAY influence behavior but MUST NOT substitute for permission checks.

## Evaluation context mapping

`featureFlagContextFromOperation(operation, attributes?)` derives the context from a running operation: the scope is `request.scope`, the principal is `request.identity.subject` (whose behaviour is decided, not the actor that carries it out) as `{ id, kind }`, and attributes are the caller's own scalars. An operation without a request has no trusted scope and fails closed. `validateFeatureFlagContext` returns a frozen copy that holds only `scope`, `principal` and `attributes`; a spread copy, a JSON round trip or a cast cannot add fields. Attributes are at most 64 entries, keys non-blank and at most 256 characters, values a boolean, a finite number or a string of at most 1024 UTF-8 bytes; the keys `targetingKey` and `xonava.*` are reserved and refused.

Vendor-neutral flat form (`toFlatFeatureFlagContext` / `fromFlatFeatureFlagContext`):

| Key | Value |
|---|---|
| `targetingKey` | principal id (absent without a principal) |
| `xonava.principal.kind` | principal kind (present exactly when `targetingKey` is) |
| `xonava.scope.id` | canonical `ExecutionScopeId` (the only key read back to rebuild the scope) |
| `xonava.scope.kind`, `xonava.scope.key` | scope kind and its identifying value (`tenantId`, `applicationKey`, `platformKey`, `systemKey`); informational, and refused on read-back if they disagree with the scope id |
| any other key | the attribute of that name |

The flat form is trusted exactly as far as the server code that builds it: never copy request input into `xonava.*` keys or into the OpenFeature API context unvalidated. Reading back refuses a missing or non-canonical scope id, an unknown `xonava.*` key, a half-given principal, and a value that is not a scalar.

## Provider guard

`createGuardedFeatureFlagProvider(provider, { telemetry?, clock?, source? })` is the one path every provider (native or bridged) goes through: the key and context are validated before the call, the fact must pass `validateFeatureFlagFact` for that key, a fact whose `expiresAt` has passed on the trusted clock is re-evaluated once and refused (`UnavailableError`) if still expired, a framework error is rethrown unchanged and any other throw becomes `UnavailableError` with the original as its cause, and each evaluation emits `feature_flag.evaluated`.

## OpenFeature bridge (`@xonava/adapters/openfeature`)

Core has no OpenFeature dependency; `@openfeature/server-sdk` is an optional peer dependency of the adapters package that only this subpath imports.

- **OpenFeature to Xonava.** `createOpenFeatureFlagProvider({ client, flags, missing?, resilience?, ttlMs?, clock?, telemetry? })` is a `FeatureFlagProvider` over an OpenFeature client. OpenFeature evaluation is typed and needs a default, so each served flag declares `{ type, default }`; an undeclared key is `NotFoundError`. The client call runs under `withResilience` (a read; default timeout 2000 ms, so a slow vendor fails with `TimeoutError`; the vendor call itself cannot be cancelled). OpenFeature never throws and returns its default on failure, so the bridge reads `errorCode` and reason `ERROR` and never treats that default as an answer.
- **Xonava to OpenFeature.** `createXonavaOpenFeatureProvider({ provider, name?, clock?, telemetry? })` is a server `Provider` over a `FeatureFlagProvider`. It requires the flat context above (an invalid one is `INVALID_CONTEXT`), serves booleans, strings and numbers, and resolves `variant`, `reason` and `flagMetadata.evaluatedAt` / `expiresAt` (ISO 8601). Object evaluation is `TYPE_MISMATCH`.
- **Hook.** `createOpenFeatureTelemetryHook({ telemetry })` emits `feature_flag.evaluated` from `finally` for every evaluation on the client or API it is registered on.

Error mapping (a fixed message is used, never the vendor's or the provider's):

| OpenFeature | Xonava |
|---|---|
| `TYPE_MISMATCH`, `PARSE_ERROR`, `INVALID_CONTEXT`, `TARGETING_KEY_MISSING`, a wrong-typed, blank-variant or non-finite value | `ValidationError` (`Feature flag provider returned an invalid fact.`) |
| `FLAG_NOT_FOUND` | `NotFoundError`; with `missing: "default"` the declared default with reason `DEFAULT` |
| `PROVIDER_NOT_READY`, `PROVIDER_FATAL`, `GENERAL`, an unknown code, a throw or rejection | `UnavailableError` |
| a deadline | `TimeoutError` |

| Xonava | OpenFeature |
|---|---|
| `NotFoundError`, an invalid flag key | `FLAG_NOT_FOUND` |
| invalid flat context | `INVALID_CONTEXT` |
| `ValidationError` from the fact (invalid fact, key mismatch) | `PARSE_ERROR` |
| fact value type differs from the requested type | `TYPE_MISMATCH` |
| `TimeoutError`, `UnavailableError`, a stale fact, any other throw | `GENERAL` |

## Errors and conformance

Invalid keys, value types/numbers, reasons, key mismatch, timestamps, or expiry ordering are validation failures; provider failure follows explicit fail behavior. H1 certifies the core structural contract. Provider conformance must separately prove trusted-clock expiry enforcement, reevaluation, absence/default behavior, provider failure behavior, and authorization separation. Traceability: `@xonava/core/feature-flags`, `@xonava/adapters/openfeature`; H1; the OpenFeature differential test (`packages/adapters/src/openfeature/__tests__/openFeatureDifferential.test.ts`) holds both bridge directions to the native provider on one flag set.
