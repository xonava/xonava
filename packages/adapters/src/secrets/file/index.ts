import { createEncryptedSecretsFile, type EncryptedSecretsFile, type EncryptedSecretsFileOptions } from "./secretsFile"

export { createEncryptedFileSecretProvider, type EncryptedFileSecretProviderOptions } from "./provider"
export { generateMasterKey, type EncryptedSecretsFile, type EncryptedSecretsFileOptions, type SecretListing, type SecretWriteOptions } from "./secretsFile"
export type { SecretType } from "./format"
export type { MasterKeys, MasterKeySource } from "./masterKeys"

/** The writer of a secrets file: set, list, prune and rekey. It is what `xonava secrets` uses. */
export function openEncryptedSecretsFile(options: EncryptedSecretsFileOptions): EncryptedSecretsFile {
  // The crash-test hook of the internal function is not passed on.
  const { path, masterKeys, lockTimeoutMs, now } = options ?? {}
  return createEncryptedSecretsFile({ path, masterKeys, ...(lockTimeoutMs === undefined ? {} : { lockTimeoutMs }), ...(now === undefined ? {} : { now }) })
}
