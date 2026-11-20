/**
 * Writes dist/<adapter>/buildId.{js,d.ts} for every built-in adapter of the package at `packageRoot` (default: the
 * current directory). Run after `tsc` and the extension rewrite, from packages/adapters: `npm run build` does this.
 * Usage: node scripts/certification/writeAdapterBuildIds.mjs [packageRoot]
 */
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { computeAdapterBuildId, writeBuildModule } from "./adapterBuild.mjs"
import { ADAPTER_KEYS, ADAPTER_PROFILES } from "./adapterProfiles.mjs"

export async function writeAdapterBuildIds(packageRoot) {
  const root = resolve(packageRoot)
  const { version } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"))
  const out = {}
  for (const key of ADAPTER_KEYS) {
    const profile = ADAPTER_PROFILES[key]
    const { buildId, files } = await computeAdapterBuildId(root, profile)
    await writeBuildModule(root, profile, buildId, version)
    out[key] = { packageName: profile.packageName, packageVersion: version, adapterBuildId: buildId, fileCount: files.length }
  }
  return out
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await writeAdapterBuildIds(process.argv[2] ?? ".")
  for (const [key, entry] of Object.entries(result)) console.log(`${key}: ${entry.adapterBuildId} (${entry.fileCount} files, ${entry.packageName})`)
}
