---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Every mutation declares its idempotency policy; the transport-level `scope.idempotency` option is removed.

- Every operation definition with `kind: "mutation"` (standard and atomic-batch) now requires `idempotency`, one of `{ mode: "required" }`, `{ mode: "derived", key: (input) => string }` or `{ mode: "forbidden" }` (`OperationIdempotencyPolicy`, `@xonava/core/operation`). A missing, malformed or unknown policy is a `ConfigurationError` naming the allowed modes; a `derived` policy without a `key` function is a `ConfigurationError`; a read that declares `idempotency` is a `ConfigurationError`. `resolveOperationIdempotencyPolicy` exposes the validated policy to transports.
- `required`: the HTTP write handler needs the `Idempotency-Key` header and answers a missing one with 400 `REQUIRED_HEADER_MISSING`, as before. `derived`: the key is `key(input)` of the validated input and travels the same scope, fingerprint and store path as a client key; a supplied header is refused with 400 `IDEMPOTENCY_KEY_NOT_ALLOWED` (new `IdempotencyKeyNotAllowedError`, `@xonava/core/domain`); a derived key that is not a non-empty string without surrounding whitespace of at most 255 characters is a `ValidationError` before any idempotency I/O. `forbidden`: no receipt is acquired and the idempotency port is never touched; a supplied header is refused with 400 `IDEMPOTENCY_KEY_NOT_ALLOWED`.
- Operations invoked outside HTTP (nested operations, jobs) are not subject to the policy; it governs how a transport obtains the key.
- The built-in CRUD create, update and delete operations declare `{ mode: "required" }`.

- Route bindings no longer carry `mutation.idempotencyRequirement`: `mutation` is `{ allowed: boolean }`. The invariant manifest derives the route's requirement from the bound operation's policy (`required | derived | forbidden`; `optional` is gone), and `deriveGuaranteeRequirements` needs the `idempotency.atomicCommitReceipt` guarantee for `required` and `derived` operations. A route that still sets `idempotencyRequirement` is a `ConfigurationError` from `compileFramework`.

Migration:

- Add `idempotency` to every mutation definition. Use `{ mode: "required" }` where clients send keys, `{ mode: "derived", key }` where the key follows from the input, and `{ mode: "forbidden" }` where keys are never used.
- Remove `idempotencyRequirement` from route `mutation` configs (declare `idempotency` on the operation instead).
- Remove `scope: { idempotency: { required } }` from `CRUD()` and `createFrameworkWriteHandler()` configuration; setting it is now a `ConfigurationError`. The old "optional key" mode no longer exists: CRUD writes always require `Idempotency-Key` and a `createIdempotencyPort`, even where the option was `{ required: false }` or omitted on a custom write handler.
- A custom write handler that is `required` or `derived` needs `resolveResourceIdentity` and `recoverCommittedResponse`; `invalidateTags` needs a `required` or `derived` operation.
- A `derived` operation resolves its input before the reservation is taken, from the request alone; a write handler with `resolveExistingRecord` cannot be `derived` (`ConfigurationError`), use `required`.
- `@xonava/testing` fixtures and documentation examples declare the policy; the guides' `adapterDeps` now include an idempotency port.
