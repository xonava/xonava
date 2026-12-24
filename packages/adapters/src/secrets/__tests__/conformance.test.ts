import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runSecretProviderConformanceTests } from "@xonava/testing"
import type { SecretEncoding } from "../request"
import { createAwsSecretsManagerProvider } from "../awsSecretsManager"
import { createCachingSecretProvider } from "../cache"
import { createEnvSecretProvider } from "../env"
import { createEncryptedFileSecretProvider, openEncryptedSecretsFile } from "../file"
import { createVaultSecretProvider } from "../vault"
import { echoingFailure, fakeSecretsManager, fakeServer, fakeVault, MARKER, type AwsStored } from "./fakes"

const BINARY = Uint8Array.from([0, 1, 2, 250, 255])
const BASE64 = Buffer.from(BINARY).toString("base64")
const encoding = (key: string): SecretEncoding => (key.startsWith("binary") ? "base64" : "text")

runSecretProviderConformanceTests("environment", () => {
  const source: Record<string, string> = { TEXT: "wf-text-1", BIN: BASE64, V1: "wf-old-1", V2: "wf-new-1" }
  return {
    provider: createEnvSecretProvider({
      source,
      keys: { text: "TEXT", binary: { variable: "BIN", encoding: "base64" }, versioned: { current: "2", versions: { "1": "V1", "2": "V2" } }, absent: "ABSENT" },
    }),
    providerName: "env",
    text: { key: "text", value: "wf-text-1" },
    binary: { key: "binary", value: BINARY },
    missingKey: "absent",
    versioned: { key: "versioned", old: { version: "1", value: "wf-old-1" }, current: { version: "2", value: "wf-new-1" } },
    rotate: () => (source.TEXT = "wf-text-2"),
  }
})

const vaultHarness = async (cached: boolean) => {
  const secrets = new Map<string, Record<string, unknown>[]>([
    ["app/text", [{ value: "wf-text-1" }]],
    ["binary", [{ value: BASE64 }]],
    ["versioned", [{ value: "wf-old-1" }, { value: "wf-new-1" }]],
  ])
  const server = await fakeServer(fakeVault(secrets))
  const broken = await fakeServer(echoingFailure)
  const make = (address: string) => createVaultSecretProvider({ address, token: "wf-token", allowInsecureLocalhost: true, encoding })
  const provider = make(server.url)
  // A cache of one millisecond, so the rotation case reads the store again.
  const caching = createCachingSecretProvider(provider, { ttlMs: 1 })
  return {
    provider: cached ? caching : provider,
    ...(cached ? {} : { providerName: "vault" }),
    text: { key: "app/text", value: "wf-text-1" },
    binary: { key: "binary", value: BINARY },
    missingKey: "absent",
    versioned: { key: "versioned", old: { version: "1", value: "wf-old-1" }, current: { version: "2", value: "wf-new-1" } },
    rotate: async () => {
      secrets.get("app/text")!.push({ value: "wf-text-2" })
      await new Promise((resolve) => setTimeout(resolve, 5))
      return "wf-text-2"
    },
    failing: { provider: cached ? createCachingSecretProvider(make(broken.url)) : make(broken.url), key: "app/text", marker: MARKER },
    storeRequests: () => server.seen.length,
    close: async () => { await server.close(); await broken.close() },
  }
}
runSecretProviderConformanceTests("Vault", () => vaultHarness(false))
// The cache answers any provider name, so the references must name the wrapped provider.
runSecretProviderConformanceTests("caching wrapper over Vault", async () => ({ ...(await vaultHarness(true)), providerName: "vault" }))

const OLD = "00000000-0000-0000-0000-000000000001"
const NEW = "00000000-0000-0000-0000-000000000002"
runSecretProviderConformanceTests("AWS Secrets Manager", async () => {
  const current = (string: string, id = NEW): AwsStored => ({ id, stages: ["AWSCURRENT"], string })
  const secrets = new Map<string, AwsStored[]>([
    ["app/text", [current("wf-text-1")]],
    ["binary", [{ id: NEW, stages: ["AWSCURRENT"], binary: BASE64 }]],
    ["versioned", [{ id: OLD, stages: ["AWSPREVIOUS"], string: "wf-old-1" }, current("wf-new-1")]],
  ])
  const server = await fakeServer(fakeSecretsManager(secrets))
  const broken = await fakeServer(echoingFailure)
  const make = (endpoint: string) => createAwsSecretsManagerProvider({ region: "eu-west-1", endpoint, allowInsecureLocalhost: true, credentials: { accessKeyId: "wf-id", secretAccessKey: "wf-key" } })
  return {
    provider: make(server.url),
    providerName: "aws-secrets-manager",
    text: { key: "app/text", value: "wf-text-1" },
    binary: { key: "binary", value: BINARY },
    missingKey: "absent",
    versioned: { key: "versioned", old: { version: OLD, value: "wf-old-1" }, current: { version: NEW, value: "wf-new-1" } },
    rotate: () => { secrets.set("app/text", [current("wf-text-2", OLD)]); return "wf-text-2" },
    failing: { provider: make(broken.url), key: "app/text", marker: MARKER },
    storeRequests: () => server.seen.length,
    close: async () => { await server.close(); await broken.close() },
  }
})

runSecretProviderConformanceTests("encrypted file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wf-secrets-"))
  const masterKeys = { active: "k1", keys: { k1: Buffer.alloc(32, 7).toString("base64") } }
  const path = join(directory, "secrets.json")
  const file = openEncryptedSecretsFile({ path, masterKeys })
  await file.set("app/text", "wf-text-1")
  await file.set("binary", BINARY)
  await file.set("versioned", "wf-old-1")
  await file.set("versioned", "wf-new-1")
  const broken = join(directory, "broken.json")
  await writeFile(broken, `{"format":"xonava-secrets","version":1,"${MARKER}":"${MARKER}"}`, { mode: 0o600 })
  return {
    provider: createEncryptedFileSecretProvider({ path, masterKeys }),
    providerName: "file",
    text: { key: "app/text", value: "wf-text-1" },
    binary: { key: "binary", value: BINARY },
    missingKey: "absent",
    versioned: { key: "versioned", old: { version: "1", value: "wf-old-1" }, current: { version: "2", value: "wf-new-1" } },
    rotate: async () => { await file.set("app/text", "wf-text-2"); return "wf-text-2" },
    failing: { provider: createEncryptedFileSecretProvider({ path: broken, masterKeys }), key: "app/text", marker: MARKER },
    close: () => rm(directory, { recursive: true, force: true }),
  }
})
