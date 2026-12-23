// Compiled source of the code blocks in docs/guides/activate-the-audit-chain.md, the Workers block of
// field-encryption.md and the direct-handler block of understanding-errors.md. documentationExamples.test.ts checks them.
import { appendFile } from "node:fs/promises"
import { createDrizzlePgAuditChain } from "@xonava/adapters/drizzle-pg"
import { xonavaAuditChainMarkers, xonavaAuditRecords } from "@xonava/adapters/drizzle-pg/schema"
import { createFetchHandler, type FetchAdapterOptions } from "@xonava/adapters/fetch"
import { createEnvSecretProvider } from "@xonava/adapters/secrets"
import { createFieldEncryption, createSecretFieldKeys } from "@xonava/core/encryption"
import { createAuditKeyring, createAuditSealer, encodeAuditCheckpoint } from "@xonava/core/events"
import { secretReference } from "@xonava/core/secrets"

export async function auditChainSetup(db: unknown, env: object) {
  // --8<-- keys
  const secrets = createEnvSecretProvider({ source: env, keys: { "audit-key": { variable: "AUDIT_KEY_1", encoding: "base64" } } })
  const keyring = createAuditKeyring(secrets, { activeKeyId: "k1", keys: { k1: secretReference("env", "audit-key") } })
  const auditSealer = createAuditSealer(keyring) // pass as `auditSealer` to every writer's persistence provider
  const auditChain = createDrizzlePgAuditChain({ db, table: xonavaAuditRecords, markers: xonavaAuditChainMarkers, keyring })
  // --8<-- end
  return { auditSealer, auditChain }
}

export async function activateAndAnchor(auditChain: ReturnType<typeof createDrizzlePgAuditChain>) {
  // --8<-- run
  await auditChain.activate() // once, when every writer has the sealer
  await auditChain.link() // then on a schedule
  await auditChain.publishCheckpoints({ publish: (checkpoint) => appendFile("anchors.jsonl", `${encodeAuditCheckpoint(checkpoint)}\n`) })
  const result = await auditChain.verify() // pass the anchors to also detect a cut tail
  // --8<-- end
  return result
}

export function workerFieldEncryption(env: object) {
  // --8<-- worker-keys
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
  // --8<-- end
  return fieldEncryption
}

export function reportedHandler(handler: Parameters<typeof createFetchHandler>[0], options: FetchAdapterOptions) {
  // --8<-- report
  const reported = createFetchHandler(handler, { ...options, reportError: (error) => console.error(error) })
  // --8<-- end
  return reported
}
