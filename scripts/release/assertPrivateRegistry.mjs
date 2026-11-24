// prepublishOnly guard for the framework packages. The packages are proprietary and are published only to GitHub Packages
// (https://npm.pkg.github.com, scope @xonava). This fails closed: unless every check below proves that the publish targets
// that registry, npm publish stops before anything is uploaded. `@xonava/adapters` also needs its certificate sets.
//
// Usage (from a package's prepublishOnly script, cwd = the package directory): node ../../scripts/release/assertPrivateRegistry.mjs
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

export const PRIVATE_REGISTRY = "https://npm.pkg.github.com"
export const ADAPTER_CERTIFICATE_SETS = Object.freeze([
  { adapter: "pg", directory: "drizzle-pg" },
  { adapter: "mysql", directory: "drizzle-mysql" },
  { adapter: "d1", directory: "drizzle-d1" },
])

/** Trims whitespace and one trailing slash, so `https://npm.pkg.github.com/` and `https://npm.pkg.github.com` compare equal. */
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
  if (manifest.private === true) violations.push(`${name} is marked "private": true, so it cannot be published to GitHub Packages`)
  if (manifest.license !== "UNLICENSED") violations.push(`${name} license is ${JSON.stringify(manifest.license)}; the framework is proprietary and must be "UNLICENSED"`)

  const configured = manifest.publishConfig?.registry
  if (normalizeRegistry(configured) !== PRIVATE_REGISTRY) {
    violations.push(`${name} publishConfig.registry is ${JSON.stringify(configured)}, must be ${PRIVATE_REGISTRY}`)
  }
  // npm exports a registry to lifecycle scripts only when it differs from its default (a --registry flag, an
  // environment variable or a non-default .npmrc). The default is never exported, so an unset value cannot show where
  // the publish goes: the publish must name GitHub Packages explicitly (--registry=https://npm.pkg.github.com, or the
  // environment variable npm_config_registry, which the release workflow sets).
  const registryKeys = Object.keys(env).filter(key => key.toLowerCase() === "npm_config_registry")
  const values = registryKeys.map(key => env[key]).filter(value => value !== undefined)
  if (values.length === 0 || values.every(value => value === "")) {
    violations.push(`npm_config_registry is not set; pass --registry=${PRIVATE_REGISTRY} so the publish target is explicit`)
  }
  for (const value of values) {
    if (value !== "" && normalizeRegistry(value) !== PRIVATE_REGISTRY) {
      violations.push(`the registry set for this publish is ${value}, must be ${PRIVATE_REGISTRY}`)
    }
  }
  const scoped = env["npm_config_@xonava:registry"]
  if (scoped !== undefined && scoped !== "" && normalizeRegistry(scoped) !== PRIVATE_REGISTRY) {
    violations.push(`the @xonava scope registry is ${scoped}, must be ${PRIVATE_REGISTRY}`)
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
  console.log(`prepublishOnly: publish target is ${PRIVATE_REGISTRY}`)
}
