import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { secretReference, type SecretProvider } from "@xonava/core/secrets"
import { afterEach } from "vitest"
import type { MasterKeys } from ".."

/** Low-entropy test keys: repeated bytes. */
export const keyText = (byte: number): string => Buffer.alloc(32, byte).toString("base64")
export const ONE_KEY: MasterKeys = { active: "k1", keys: { k1: keyText(1) } }
export const BOTH_KEYS: MasterKeys = { active: "k2", keys: { k1: keyText(1), k2: keyText(2) } }

const directories: string[] = []
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }) })

export async function workspace(): Promise<{ readonly directory: string; readonly path: string; readonly keyFile: string }> {
  const directory = await mkdtemp(join(tmpdir(), "wf-secrets-"))
  directories.push(directory)
  return { directory, path: join(directory, "secrets.json"), keyFile: join(directory, "master.key") }
}

export const value = async (provider: SecretProvider, key: string, version?: string): Promise<string | Uint8Array> =>
  (await provider.resolve(secretReference("file", key, version))).value

export const rejection = async (work: Promise<unknown>): Promise<Error> => {
  try { await work } catch (error) { return error as Error }
  throw new Error("Expected a refusal")
}

export interface FileContent { format: string; version: number; counter: number; macKeyId: string; mac: string; entries: { name: string; version: number; createdAt: string; type: string; sealed: string }[] }

export const readContent = async (path: string): Promise<FileContent> => JSON.parse(await readFile(path, "utf8")) as FileContent
export const writeContent = (path: string, content: unknown): Promise<void> => writeFile(path, typeof content === "string" ? content : JSON.stringify(content), { mode: 0o600 })
