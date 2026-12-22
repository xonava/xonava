---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Secrets providers (0.10, workstream 7). Opt-in; nothing changes for an application that does not use them.

- New subpath `@xonava/adapters/secrets`: environment variables or Worker bindings, HashiCorp Vault KV v2, AWS Secrets Manager (signed requests over `fetch`, no SDK) and a bounded cache with one read per secret, `refresh` for rotation and opt-in stale values during an outage.
- `SecretValue` has an optional `version`: the version that was read. Custom providers need no change.
- `@xonava/core/resilience` now exports `abortSignalError`.
- `runSecretProviderConformanceTests` (`@xonava/testing/contracts/secret-provider`) checks your own provider.
