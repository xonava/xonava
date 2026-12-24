# Machine identity

Module: `@xonava/core/machine-identity`. Guide: [machine-identity.md](../guides/machine-identity.md). The words MUST and
MUST NOT are used as in [normative-language.md](normative-language.md).

## Model

A **service account** is tenant-scoped or platform: name, status (`active` or `disabled`), owner and attributes for
policies. It holds **API keys**. A key principal is a `service` principal with
`authentication.method = "xonava-api-key"` and an `authentication.restriction` naming the key, its operations and its
entity actions. It MUST be actor and subject at once, with no delegation chain: a key never acts as a human.

## Key format and storage

`<prefix>_<keyId>_<secret>`: a short configurable prefix (default `sk`), a public random key id, and 32 bytes from the
Web Crypto random generator, base64url. Stored: the unique key id, SHA-256 of the secret (HMAC-SHA-256 when a pepper is
configured), the last four characters, scopes, `expiresAt`, `createdBy`, `revokedAt`, `lastUsedAt`.

No slow password hash is used. A slow hash protects low-entropy secrets from guessing; a uniformly random 256-bit
secret cannot be guessed from its hash, and a slow hash would only make every request a denial-of-service lever.

The full key is returned by create and rotate, once. It MUST NOT appear in logs, errors, audit, idempotency records or
serialized objects. A replayed create or rotate answers metadata with `secretAlreadyShown: true` and no secret.

## Verification

Look up by key id, then compare hashes in constant time. Malformed, unknown, wrong, expired, revoked and disabled all
answer the same `UnauthorizedError`; an unknown key id does the same hash work. Malformed or oversized input causes no
database read. A key is expired at `expiresAt` itself. There is no verification cache: revocation and disabling apply
to the next verification. `lastUsedAt` is written at most once per interval, in the background; a failed write never
fails the request.

## Scopes

A scope is `operation:<key>` or `entity:<module>:<action>`, validated against the registered catalog at creation. An
empty list grants nothing. Scopes only narrow: a call needs the application's decision for the account **and** a
matching scope. They are checked for every operation (including atomic batch, nested and composed), for framework CRUD
lists, details, writes and custom handlers, and for `read` on the target of a planned include.

Work a key enqueues carries the restriction in its execution authority. It runs only if
`identity.authorityRevalidator()` confirms the key is still live at run time; without that verifier it does not run. After that
check, and only then, the worker's request boundary accepts the two principal objects of the stored authority; a copy of
them is refused. The framework's own cleanup of bulk files does not carry the restriction.
Issuing or rotating asks the `scope.grant` authorization action, and a key can grant only a subset of its own scopes.

## Management

Account create, disable, enable and list, and key create, rotate, revoke and list run as operations with authorization,
atomic audit, idempotency and tenant isolation. Operation keys are `xonava.machine-identity.<action>`.

Rotation creates a successor; the predecessor expires after `overlapMs` (default 0, bounded). Of two concurrent
rotations of one key, one succeeds. Revocation is immediate and does not cascade to successors unless
`includeSuccessors` is set. `pruneKeys` is trusted host maintenance, not an operation.
