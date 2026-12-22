---
"@xonava/core": minor
"@xonava/adapters": minor
---

Field-level encryption (0.10, workstream 8). Opt-in: entities without `encrypted` fields and providers without `fieldEncryption` are unchanged.

- New `@xonava/core/encryption`: AES-256-GCM through Web Crypto with a key per tenant, record and field, ciphertext bound to entity, field, tenant and record id, a versioned envelope carrying the key id, blind indexes for equality, a re-encryption job (`reencryptFields`) for rotation and for migrating plaintext, and an encrypting temporal history store.
- `FieldDescriptor.encrypted`, `capabilities.fieldEncryption` and the `fieldEncryption` option of the three Drizzle providers. Sorting, searching, cursors and caching of encrypted fields are refused; audit and outbox records mask them; idempotent responses are sealed.
- Fixed: the MySQL adapter's `updateOneWhere` read the whole table to find a row by a string primary key.

See the guide (`docs/guides/field-encryption.md`) and specification (`docs/spec/field-encryption.md`).
