# Secrets providers

The application names secrets with references; a provider turns a reference into a value
([contract](../spec/secrets.md)). Definitions, configuration and logs hold references only.

```ts
import { secretReference } from "@xonava/core/secrets"
import { createCachingSecretProvider, createVaultSecretProvider } from "@xonava/adapters/secrets"

const secrets = createCachingSecretProvider(
  createVaultSecretProvider({ address: "https://vault.internal:8200", token: () => currentToken() }),
)
const key = await secrets.resolve(secretReference("vault", "billing/signing-key"))
```

The first argument of `secretReference` must be the provider's `name`. A provider refuses a reference that names
another one.

## Which provider

| Runtime | Provider | Credentials |
|---|---|---|
| Cloudflare Workers | Environment (secret bindings); Vault or AWS over HTTPS when secrets must be shared or rotated without a deploy | A Worker secret holding the Vault token or AWS keys |
| Node on AWS (ECS, EKS, EC2, Lambda) | AWS Secrets Manager | The SDK's credential chain, passed as a function |
| Node elsewhere, Bun, Deno | Vault, or AWS; environment where the platform injects secrets | A token from your Vault agent or login |
| Local development, or one Node host without a vault | Encrypted file | A master key file, or the keys in an environment variable |
| Tests | Environment | None |

The environment provider is the simplest: no network, but a new value needs a restart or deploy, and every process that
has the variable holds the secret. A vault gives access control, an audit log and versions, and adds a dependency on the
request path, which the cache softens.

No provider needs a vendor SDK. All use Web Crypto and `fetch` only, except the encrypted file, which needs Node.js.

## Environment variables and Worker bindings

You pass the source, and only the keys you list can be resolved.

```ts
const secrets = createEnvSecretProvider({
  source: process.env, // on a Worker: the `env` argument
  keys: {
    "payments-token": "PAYMENTS_TOKEN",
    "audit-key": { variable: "AUDIT_KEY_B64", encoding: "base64" }, // resolves to bytes
    "field-key": { current: "2", versions: { "1": "FIELD_KEY_1", "2": "FIELD_KEY_2" }, encoding: "base64" },
  },
})
await secrets.resolve(secretReference("env", "audit-key"))
```

An unlisted key, and an unset or empty variable, are `NotFoundError`. Make a binary key with
`openssl rand -base64 32`.

## Encrypted file (Node.js)

Secrets in one local file, each value sealed with AES-256-GCM under a master key you hold. Keys of a `.env` file sit in
plain text; here a copy of the secrets file alone discloses names, versions and dates, but no value.

```sh
export XONAVA_SECRETS_FILE=./secrets.xonava.json
export XONAVA_MASTER_KEY_FILE="$HOME/.config/myapp/master.key"   # outside the repository

npx xonava secrets generate-key            # creates the key file, mode 0600
npx xonava secrets set billing/signing-key # asks for the value, without echo
npx xonava secrets set tls/key < key.pem   # or reads it from a pipe
npx xonava secrets list
```

```ts
import { createEncryptedFileSecretProvider } from "@xonava/adapters/secrets/file"
import { secretReference } from "@xonava/core/secrets"

const secrets = createEncryptedFileSecretProvider({
  path: "secrets.xonava.json",
  masterKeys: { file: process.env.XONAVA_MASTER_KEY_FILE! }, // or process.env.XONAVA_MASTER_KEYS
})
await secrets.resolve(secretReference("file", "billing/signing-key"))
```

It suits local development and a single host. It gives no access control beyond the file's owner and no audit log, and
every process that has a master key can read every value: use a vault when those matter. To run the starter or an
example this way, resolve its secrets (`AUTH_SECRET`, the database URL) from this provider in the composition root
instead of from `process.env`.

**Master keys** are 32 random bytes each, never a passphrase: this release has no key derivation from one. The key file
and `XONAVA_MASTER_KEYS` hold the same JSON: `{"active":"k1","keys":{"k1":"<base64>"}}`. New writes use `active`; readers
use whichever listed key the file names. Do not commit the key file, and back it up apart from the secrets file: without
it the values are gone.

**Files** must be regular files that only their owner can read or write (`chmod 600`); a symbolic link, a group or
other permission bit, or an oversized file (secrets 4 MiB, keys 64 KiB, one value 64 KiB) is refused. Modes are not
checked on Windows. Git does not keep mode 600, so set it after a checkout.

**Changes** are picked up by a running application: the file and the key file are read again when they change. A writer
takes `<file>.lock`, writes a new file beside the old one, syncs it and renames it over, so a reader or a crash sees the
old or the new file. A lock left by a dead process on the same host is taken over. A lock it cannot judge (another host
on a shared volume, or a process id in use again) is not: delete it once you know no writer runs. Keep the file on a
local file system.

**A value** is rotated with `set`, which adds a version; readers without a version get the newest, and older versions
stay readable until `xonava secrets prune [name] --keep <n> --yes`.

**The master key** is rotated in this order:

1. `xonava secrets generate-key` adds a key and makes it active. Until step 3 nothing is written under it.
2. Give every running process the new key file (a key file is read again by itself; `XONAVA_MASTER_KEYS` needs a
   restart). Do not `set` anything before this: the file would be authenticated under a key they lack.
3. `xonava secrets rekey` re-encrypts every version in one write.
4. Remove the old key from the key file when no copy of the old secrets file is still needed. If the old key leaked,
   also change the values: whoever has it can read any copy made before.

**Damage.** The whole file is authenticated: an entry that was changed, swapped, renamed, removed or added by someone
without the master key makes every read fail. Putting back an older complete file is not detected. The provider answers
nothing from a file it cannot read or verify (`UnavailableError`; a refused permission or an unknown key or format is
`ConfigurationError`); wrap it in the cache with `staleIfUnavailableMs` to keep serving values already read while the
file is missing or damaged, as during a vault outage. A damaged file is never written over: restore a copy.

## HashiCorp Vault (KV version 2)

A key is `path` or `path#field` under the mount; without `#field` the field is `value` (`defaultField`). The version is
the KV version number. Values are strings: store binary as base64 and say which keys are binary.

```ts
const secrets = createVaultSecretProvider({
  address: "https://vault.example.com:8200",
  mount: "secret",
  namespace: "team-a",            // Enterprise / HCP only
  token: () => readTokenSink(),   // read on every request
  encoding: (key) => (key.startsWith("keys/") ? "base64" : "text"),
})
```

The token needs `read` on `<mount>/data/<path>`. Keep path parts that come from a tenant or user to identifiers you
validated: the provider refuses empty, `.` and `..` segments, but the Vault policy is what limits which paths are read.

For a Vault development server, `http://127.0.0.1:8200` is accepted with `allowInsecureLocalhost: true`.

## AWS Secrets Manager

A key is a secret name or ARN, with `#field` to take one string member of a JSON secret (what the console creates). A
version is a version id or `stage:<label>`. `SecretBinary` resolves to bytes; `encoding` decodes base64 held as text.

```ts
import { fromNodeProviderChain } from "@aws-sdk/credential-providers" // your dependency, only on Node

const chain = fromNodeProviderChain()
const secrets = createAwsSecretsManagerProvider({
  region: "eu-west-1",
  credentials: () => chain(),
})
await secrets.resolve(secretReference("aws-secrets-manager", "prod/db#password"))
```

On a Worker, pass `{ accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY }`. The principal
needs `secretsmanager:GetSecretValue`, and `kms:Decrypt` for a customer-managed key. Set `endpoint` for a VPC, FIPS or
other-partition endpoint.

The provider signs requests itself (Signature Version 4, checked against AWS's published vectors) instead of depending
on the SDK: it is one request type, it runs unchanged on Workers, and it adds no dependency tree to a path that handles
secrets. The SDK stays your choice for obtaining credentials, which is the part that is not worth rebuilding.

## Caching

`createCachingSecretProvider(provider, options)`:

| Option | Default | Meaning |
|---|---|---|
| `ttlMs` | 300000 | How long a value is reused; a shorter provider expiry wins |
| `maxEntries` | 100 | Least recently used secrets are dropped beyond this. Size it above the number of tenant keys in use |
| `loadTimeoutMs` | 10000 | Limit for one read |
| `staleIfUnavailableMs` | 0 (off) | Serve the last value this long after `ttlMs` while the store is unavailable |
| `onStale` | none | Told when that happens; count it and alert |

Concurrent callers share one read. Failures are not cached. An expired value is never returned. A stale value is served
only for an outage (unavailable or timed out), never when the store says the secret is gone or access is refused.
Turning staleness on also lengthens how long a revoked secret can keep working while the store is unreachable.

## Rotation

Two kinds, and they need different care.

**Credentials** (an API token, a password): write the new value, keep the old one valid at the other side, and wait
`ttlMs` or call `refresh(reference)` in each process. Then revoke the old one.

**Keys that protect stored data**: old data stays readable only with the old key, so never overwrite it in a store
without versions. Store the key version beside the data:

```ts
const latest = await secrets.resolve(secretReference("vault", `tenants/${tenantId}/field-key`))
// write: protect with latest.value, and store latest.version beside the data
const old = await secrets.resolve(secretReference("vault", `tenants/${tenantId}/field-key`, storedVersion))
```

A reference without a version is cached like any other, so writers move to a new key within `ttlMs`; `refresh` moves
them at once. Readers name the version, so they need no coordination. Keep every version that still protects data: a
Vault KV mount deletes versions beyond `max_versions`, and AWS removes versions without a staging label, so set the
mount's limit accordingly, and for AWS keep a staging label on each version you need or use one secret per key id (as
[audit keys](../spec/audit-chain.md) do).

## Failures

| Error | Meaning |
|---|---|
| `ValidationError` | The reference is malformed or names another provider |
| `NotFoundError` | No such secret, field or version |
| `ConfigurationError` | The store refused the request, redirected it, or the stored value has the wrong form |
| `UnavailableError` | The store is unreachable, sealed, throttling or answered nonsense |
| `TimeoutError`, `CancelledError` | The deadline, time limit or signal ended the request |

Errors carry no value, credential, response text or underlying cause, so they are safe to log. That also means the
store's own message is not there: use the store's audit log to see why a request was refused.

A resolved value does not appear in JSON, `console.log` or a spread copy; read `.value` where you use it, never log it,
and call `dispose()` when done.

## Writing your own provider

Return `createSecretValue({ value, version, expiresAt })` and run the shared suite:

```ts
import { runSecretProviderConformanceTests } from "@xonava/testing/contracts/secret-provider"

runSecretProviderConformanceTests("my store", () => ({
  provider: myProvider,
  providerName: "mine",
  text: { key: "a", value: "marker-1" },
  missingKey: "absent",
}))
```

Fill the store with markers, not real secrets. Each optional part of the harness (binary, versions, rotation, a failing
store) adds its tests.
