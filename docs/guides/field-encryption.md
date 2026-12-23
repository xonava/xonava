# Field encryption

Encrypt chosen columns so that a database dump, a backup or a read replica does not show them. It does **not** protect
against whoever controls your application server or your secret store, which see plaintext
([threat model](../spec/security.md#threat-model)). Rules and formats: [specification](../spec/field-encryption.md).

## Declare the fields

```ts
const patient = {
  name: "patient", primaryKey: "id", tenantField: "tenantId",
  fields: {
    id: { type: "string" },
    tenantId: { type: "string" },
    email: { type: "string", encrypted: { blindIndex: { field: "emailIndex" } } },
    emailIndex: { type: "string", nullable: true },
    notes: { type: "string", nullable: true, encrypted: true },
  },
} as const
```

The columns are `text`. Add the index your lookups need, for example on `(tenant_id, email_index)`. The entity's
definition needs `cache: false`; `email` may be in `filterableColumns`, not in `sortableColumns` or
`searchableColumns`.

## Create the keys

Each tenant needs two secrets of 32 random bytes, one for values and one for blind indexes, in a store that has
versions (Vault KV 2, AWS Secrets Manager, or [versioned Worker bindings](#on-cloudflare-workers)). Create them when you provision the tenant.

```ts
import { createFieldEncryption, createSecretFieldKeys } from "@xonava/core/encryption"
import { secretReference } from "@xonava/core/secrets"
import { createCachingSecretProvider, createVaultSecretProvider } from "@xonava/adapters/secrets"

const secrets = createCachingSecretProvider(createVaultSecretProvider({ address, token }), { maxEntries: 5_000 })
const fieldEncryption = createFieldEncryption({
  keys: createSecretFieldKeys({
    secrets,
    reference: (scope, version) => secretReference("vault", `tenants/${scope.tenantId}/field-${scope.purpose}`, version),
  }),
})
const persistence = createDrizzlePersistenceProvider({ db, registry, fieldEncryption })
```

Size the cache above the number of tenant keys in use (two per tenant, plus older versions): the default of 100 entries
makes a large deployment read the store on most requests.

### On Cloudflare Workers

The environment secret provider works when each key lists its `versions`. A reference without a version reads `current`.

```ts
const secrets = createEnvSecretProvider({
  source: env,
  keys: {
    "tenant-t1/field-value": { current: "2", versions: { "1": "T1_VALUE_1", "2": "T1_VALUE_2" }, encoding: "base64" },
    "tenant-t1/field-index": { current: "1", versions: { "1": "T1_INDEX_1" }, encoding: "base64" },
  },
})
const fieldEncryption = createFieldEncryption({
  keys: createSecretFieldKeys({
    secrets,
    reference: (scope, version) => secretReference("env", `tenant-${scope.tenantId}/field-${scope.purpose}`, version),
  }),
})
```

Keep older versions listed until everything sealed with them is re-encrypted. One key set per tenant needs one binding
per tenant, purpose and version, so a vault suits many tenants better. The single-variable form
(`"<key>": "<VARIABLE>"`) reports no versions and cannot be used here.

## Encrypt data that already exists

1. Add the index column. Declare the field with `acceptPlaintext: true` and deploy it everywhere.
2. Run the job for each tenant until a whole pass is clean.
3. Remove `acceptPlaintext`.

```ts
import { reencryptFields } from "@xonava/core/encryption"

let after: string | null = null
do {
  const batch = await reencryptFields({ persistence, entity: patient, tenantId, ...(after ? { after } : {}) })
  report(batch) // { scanned, rewritten, conflicts, unreadable, next }
  after = batch.next
} while (after !== null)
```

`persistence` is the adapter's provider, not a tenant-scoped wrapper. Persist `after` to resume a long run. Grant the
job the same care as a database migration: it reads every value.

## Rotate a key

1. Store a new version of the tenant's secret. Old values stay readable; new writes use the new version once caches
   expire.
2. Run the job above for every entity of that tenant until a pass is clean, wait the cache lifetime, run it again.
3. Keep the old version until idempotent responses and history sealed under it have expired; then destroy it.

To rotate an **index** key, also return the old version ids from `previousIndexKeyIds` so lookups match both, and remove
them after the job. A `unique` blind index cannot be rotated while writes continue: stop writes first.

## Erase a tenant

Destroying every version of the tenant's two secrets makes its encrypted values unreadable, including those in backups.
It does not remove the plain columns, the rows, or values your own code copied elsewhere.

## History

Your code writes temporal history, so wrap the store wherever a state holds encrypted fields:

```ts
const history = createEncryptedTemporalHistoryStore(temporalStore, fieldEncryption)
```

Use the unwrapped store for retention pruning.

## Cost

`npm run bench:cpu` measures it. On the machine used to build this (Node 22, 4 cores), a page of 50 rows with one
encrypted field cost about 7 ms more than the plain page (about 150 µs a value, mostly the per-record key derivation and
Web Crypto's call overhead), and one insert with a blind index about 1 ms more. Encrypt the fields that need it, not
whole rows. An envelope is longer than its value: about 60 bytes plus 4/3 of the plaintext, which also shows the
plaintext's length.
