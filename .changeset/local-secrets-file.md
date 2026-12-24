---
"@xonava/adapters": minor
---

Encrypted local file secrets for Node.js: `createEncryptedFileSecretProvider`, `openEncryptedSecretsFile` and
`generateMasterKey` in the new `@xonava/adapters/secrets/file` subpath, and the `xonava secrets set|list|prune|rekey|generate-key`
commands. Opt-in; nothing changes for applications that do not use it.
