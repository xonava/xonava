// prepublishOnly guard for the framework packages. The packages are MIT licensed and are published only to the public npm
// registry (https://registry.npmjs.org, scope @xonava). This fails closed: unless every check below proves that the publish
// targets that registry, npm publish stops before anything is uploaded. `@xonava/adapters` also needs its certificate sets.
//
// Usage (from a package's prepublishOnly script, cwd = the package directory): node ../../scripts/release/assertPublicRegistry.mjs
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

export const PUBLIC_REGISTRY = "https://registry.npmjs.org"
export const ADAPTER_CERTIFICATE_SETS = Object.freeze([
  { adapter: "pg", directory: "drizzle-pg" },
  { adapter: "mysql", directory: "drizzle-mysql" },
  { adapter: "d1", directory: "drizzle-d1" },
])

/** Trims whitespace and one trailing slash, so `https://registry.npmjs.org/` and `https://registry.npmjs.org` compare equal. */
export function normalizeRegistry(value) {
  return typeof value === "string" ? value.trim().replace(/\/+$/, "") : undefined
}

async function certificateViolations(packageRoot, manifest) {
  const violations = []
  for (const { adapter, directory } of ADAPTER_CERTIFICATE_SETS) {
    const certificatePath = join(packageRoot, "dist", "certificates", `${adapter}.json`)
    let set
    try {
      set = JSON.parse(await readFile(certificatePath, "utf8"))
    } catch (error) {
      violations.push(`${certificatePath} is missing or unreadable (${error.code ?? error.message}); download the release-certificates artifact before publishing`)
      continue
    }
    if (set?.adapter?.packageName !== `@xonava/adapters/${directory}`) {
      violations.push(`${certificatePath} names ${JSON.stringify(set?.adapter?.packageName)}, expected @xonava/adapters/${directory}`)
    }
    if (set?.adapter?.packageVersion !== manifest.version) {
      violations.push(`${certificatePath} was emitted for version ${JSON.stringify(set?.adapter?.packageVersion)}, but the package is ${manifest.version}`)
    }
    const buildModulePath = join(packageRoot, "dist", directory, "buildId.js")
    let buildId
    try {
      buildId = /export const ADAPTER_BUILD_ID = "([^"]+)"/.exec(await readFile(buildModulePath, "utf8"))?.[1]
    } catch (error) {
      violations.push(`${buildModulePath} is missing (${error.code ?? error.message}); build the adapters package`)
      continue
    }
    if (buildId === undefined) violations.push(`${buildModulePath} has no ADAPTER_BUILD_ID; build the adapters package`)
    else if (set?.adapter?.adapterBuildId !== buildId) violations.push(`${certificatePath} was emitted for build ${JSON.stringify(set?.adapter?.adapterBuildId)}, but dist/${directory} is build ${buildId}`)
  }
  return violations
}

/**
 * Returns every reason the package at `packageRoot` must not be published with these npm environment variables.
 * An empty array means the publish may proceed.
 *
 * @param {{ packageRoot: string, env: Record<string, string | undefined> }} options
 * @returns {Promise<string[]>}
 */
export async function publishViolations({ packageRoot, env }) {
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"))
  const name = manifest.name
  const violations = []
  if (manifest.private === true) violations.push(`${name} is marked "private": true, so it cannot be published`)
  if (manifest.license !== "MIT") violations.push(`${name} license is ${JSON.stringify(manifest.license)}; the framework is open source and must be "MIT"`)

  const config = manifest.publishConfig ?? {}
  if (config.access !== "public") violations.push(`${name} publishConfig.access is ${JSON.stringify(config.access)}, must be "public"`)
  if (config.provenance !== true) violations.push(`${name} publishConfig.provenance is ${JSON.stringify(config.provenance)}, must be true`)
  // A registry in publishConfig would redirect the publish; the default (npmjs.org) is the only allowed target.
  if (config.registry !== undefined && normalizeRegistry(config.registry) !== PUBLIC_REGISTRY) {
    violations.push(`${name} publishConfig.registry is ${JSON.stringify(config.registry)}, must be ${PUBLIC_REGISTRY} or unset`)
  }
  // Any registry named by the environment (a --registry flag, an environment variable or a non-default .npmrc, which
  // npm exports to lifecycle scripts) must be the public one. An unset registry means npm's default, npmjs.org.
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === "") continue
    const lower = key.toLowerCase()
    if (lower === "npm_config_registry" || (lower.startsWith("npm_config_@") && lower.endsWith(":registry"))) {
      if (normalizeRegistry(value) !== PUBLIC_REGISTRY) violations.push(`the registry set for this publish (${key}) is ${value}, must be ${PUBLIC_REGISTRY}`)
    }
  }

  if (name === "@xonava/adapters") violations.push(...(await certificateViolations(packageRoot, manifest)))
  return violations
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const packageRoot = resolve(process.argv[2] ?? ".")
  const violations = await publishViolations({ packageRoot, env: process.env })
  if (violations.length > 0) {
    for (const violation of violations) console.error(`prepublishOnly refused: ${violation}`)
    process.exit(1)
  }
  console.log(`prepublishOnly: publish target is ${PUBLIC_REGISTRY}`)
}
