# Field encryption

`@xonava/core/encryption` encrypts declared fields before they reach the database and opens them when they are read.
Opt-in: an entity without `encrypted` fields behaves as before. How to set it up: [guide](../guides/field-encryption.md).

## Scope and requirements

A field with `encrypted: true`, or `encrypted: { blindIndex?, acceptPlaintext? }`, MUST be of type `string` or `custom`
(with a durable codec) over a text column. It MUST NOT be the primary key, tenant, version or soft-delete field. The
primary key of an entity with encrypted fields MUST be a `uuid` or `string` assigned before the insert; the repository
assigns a UUID when the caller gives none, and an atomic-batch insert MUST carry the id.

A provider MUST refuse an entity with encrypted fields unless it was built with `fieldEncryption`, and MUST refuse a
descriptor whose encryption declaration differs from the registered one. An update MUST NOT change the id or tenant of
a record with encrypted fields.

## Envelope

| Value | Form |
|---|---|
| Field | `xenc1.<key id>.<nonce>.<ciphertext and tag>` |
| Framework document (idempotent response, temporal state) | `xdoc1.<key id>.<nonce>.<ciphertext and tag>` |
| Blind index | `xbi1.<key id>.<HMAC>` |

Segments are unpadded base64url. The key id is the secret's version and is not secret. The plaintext of a field is its
canonical JSON.

- **Cipher:** AES-256-GCM through Web Crypto, a fresh random 96-bit nonce per value, 128-bit tag.
- **Key per record field:** HKDF-SHA256 of the tenant's key, with an empty salt and, as `info`, the canonical JSON of
  `["xenc1.", entity, field, tenantId or null, recordId]`. The entity is `namespace:name` when it has a namespace.
- **Additional authenticated data:** the same list followed by the key id.

A value copied to another entity, field, tenant or record, or relabelled with another key id, does not authenticate.
`uuid` ids are lowercased before binding. Renaming an entity, its namespace or a field therefore breaks decryption.

## Message limit

NIST SP 800-38D allows at most 2^32 messages under one AES-GCM key with random 96-bit nonces. A derived key here covers
one field of one record, so the limit is 2^32 writes of one field of one record under one tenant key, however many rows
the tenant has. Rotating the tenant's key starts every count again. The framework does not count writes. Documents are
keyed by their kind, tenant and id in the same way.

## Keys

`createSecretFieldKeys` reads keys from a [secret provider](secrets.md): one secret per tenant and purpose
(`encryption`, `index`), 32 random bytes or their base64 text. The provider MUST report versions. Writes use the
current version; a stored value is read with the version it names. A key that cannot be resolved, or a destroyed one,
makes its values unreadable: reads fail with `PersistenceError`. An unavailable store is reported as unavailable, not
as a destroyed key.

One unit of work (a page, a command batch) looks each key up at most once.

## Failing closed

A read MUST fail, never return `null` or the envelope, when the key is unknown or wrong, the value was changed or
moved, or a value in an encrypted column is not an envelope. Only a field declared `acceptPlaintext` returns a stored
plaintext value.

## Queries

`isNull` and `isNotNull` work on every encrypted field. `eq`, `neq` and `in` need a blind index and name the tenant
(through the tenant-scoped provider or an equality in the filter). Every other comparison, sorting, searching, cursor
use, a relation key and an entity scope are refused, at definition where declared and again in the repository.

A blind index is HMAC-SHA256 under the tenant's index key over `["xbi1.", entity, field, tenantId or null, plaintext]`.
Comparison is of the exact canonical value: case and trailing spaces count, whatever the column's collation would do
with plaintext.

**What it reveals** to a reader of the database: which rows of one tenant hold the same value in that field, and so how
often each value occurs; which rows hold `null`; and which index key version wrote the row. It reveals nothing across
tenants, fields or entities, and the value cannot be tested without the index key. A field with few possible values or a
skewed distribution can be guessed from frequencies; do not index such a field.

`blindIndex.unique` admits a database unique constraint on the index column (with the tenant column). Its index key
cannot be rotated while writes continue, because two keys give one value two indexes: writes are refused while a
previous index key is listed.

## Migration of existing plaintext

With `acceptPlaintext: true`, writes are encrypted, reads return either form, and equality also matches rows that have
no index yet. `reencryptFields` encrypts the rest. When a whole pass reports nothing rewritten, no conflicts and
nothing unreadable, remove the flag. Every writer MUST already be encrypting before the last pass. A unique blind index
does not constrain rows that are not migrated.

## Rotation and re-encryption

New writes use the new key as soon as the key source reports it (a caching provider: within its `ttlMs`). Old values
stay readable under their key id. `reencryptFields` rewrites one tenant's rows of one entity in bounded batches in
primary-key order, resumable from `next`. It writes a row only if it still holds what was read, so a concurrent update
is never lost, and does not change the row's version. A row it cannot open is listed in `unreadable` and left alone.
Before destroying an old key version: finish a clean pass for every entity, wait at least the key cache's lifetime, and
run one more.

Idempotent responses and temporal states sealed under an old key are not rewritten: keep the key version until they
have expired or been pruned.

## Where else the value goes

| Destination | What happens |
|---|---|
| Entity table | Encrypted; blind index beside it |
| Audit records, and outbox messages built from them | The field is masked, the index omitted, whatever the entity declares |
| Idempotency table | The response body is sealed; the request fingerprint is an HMAC under the index key |
| Temporal history | Only through `createEncryptedTemporalHistoryStore`, which seals the whole state |
| Response cache | Refused: `cache: false`, also for an entity that includes an encrypted one |
| Logs, errors, telemetry | The framework puts no field value in them; the database sees envelopes |
| OpenAPI document | Built from schemas and the examples you write; no stored value reaches it |
| ABAC conditions | `eq`, `neq`, `in`, `isNull`, `isNotNull` under the rules above; anything else is refused on every route |
| Masking, projection | Applied to the opened values, as for plain fields |

Job payloads, events your code appends, custom audit records, workflow state and your own logs hold what your code puts
in them; the framework does not know which of those values came from an encrypted field.

Turning encryption on, or rotating an index key, changes request fingerprints: a retry of a request first sent before
the change is answered with a conflict instead of a replay.
