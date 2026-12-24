# Secrets

## Scope and requirements

A secret reference is opaque. Resolution MUST occur only through an authorized provider and MUST return secret value or explicit absence/failure according to contract. Secret values MUST NOT be serialized into definitions, logs, telemetry, errors, cache keys, fingerprints, or certification evidence.

A reference contains non-empty provider and key plus OPTIONAL non-empty version; it MUST NOT contain an embedded `value`. A resolved value is text or binary with OPTIONAL valid expiry, OPTIONAL version and OPTIONAL disposal operation. A provider whose store has versions MUST report the version it read, and resolving a reference with that version MUST return the same value while the store keeps it, so that data protected with a current key can name the key that protected it. Callers MUST treat the value as sensitive until disposal and MUST NOT assume text encoding for binary data. Resolution options MAY carry cancellation and an absolute epoch-millisecond deadline; expired/cancelled requests fail before new provider work.

## Lifecycle and conformance

Implementations SHOULD support rotation without changing logical references and MUST define value lifetime/caching. Expired values MUST NOT be returned as current. Disposal MUST be safe to invoke according to the language profile and SHOULD clear mutable secret buffers where feasible. Invalid references/expiry are validation failures; missing provider capability/configuration failure; provider error dependency failure. Conformance covers construction/type guard, hostile embedded value, text/binary, expiry, cancellation/deadline, disposal, rotation/version, provider failure, and non-disclosure. The reference implementations are `@xonava/adapters/secrets` ([guide](../guides/secrets.md)): a provider answers only references that name it, a missing secret is `NotFoundError`, a refused one `ConfigurationError`, an unreachable or throttling store `UnavailableError`. `runSecretProviderConformanceTests` in `@xonava/testing/contracts/secret-provider` checks an implementation. The contract is read-only: creating, listing and deleting secrets belong to the store's own tools.

## Encrypted file (`@xonava/adapters/secrets/file`)

The file is JSON: `format` `xonava-secrets`, `version` 1, `counter` (rises with every write), `macKeyId`, `entries` and `mac`. An entry is `name`, `version` (positive integer, never reused for a name while a later one exists), `createdAt`, `type` (`text` or `binary`) and `sealed`, a core document envelope (`xdoc1.`: key id, nonce, AES-256-GCM ciphertext) whose additional data binds the file format version, name, version, type, date and key id. `mac` is HMAC-SHA256 under a key derived from master key `macKeyId`, over the format, version, counter, `macKeyId` and every entry in order. Names, versions, dates and key ids are readable by anyone with the file; values are not.

A reader MUST verify `mac` before using any entry and MUST refuse unknown properties, unknown format versions and a repeated name and version. A reader MUST NOT answer from a file that no longer verifies. A writer MUST NOT write over a file that does not verify, MUST hold an exclusive lock, and MUST replace the file atomically, so that a crash at any step leaves the old or the new file. Restoring an older complete file is not detected.

Traceability: `@xonava/core/secrets`, `@xonava/adapters/secrets`; H1.
