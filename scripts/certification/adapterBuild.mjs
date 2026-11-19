/**
 * The adapter build id (0.4.4): a deterministic SHA-256 over one built adapter's files.
 *
 * File set (exact, in this order of definition):
 *   1. Start from each of the profile's `entries` (dist/<entry>.js and its .d.ts).
 *   2. Follow every relative import (`./` or `../`) of each file reached, in `.js` and `.d.ts`, and include the `.js` and
 *      `.d.ts` of every module reached. The result is the adapter's relative-import closure inside dist/. Non-relative
 *      imports (other packages, including @xonava/core) are not followed: the framework version and source revision on the
 *      certificate bind those.
 *   3. Add every file under migrations/<dialect>/ of the adapters package (the schema the adapter depends on).
 *   Excluded by construction and asserted: buildId.js / buildId.d.ts (generated from this digest) and anything under
 *   dist/certificates/ (generated from it). A file that imports either would change the digest and is refused.
 *
 * Digest: SHA-256 over the UTF-8 line "xonava-adapter-build-id v1\n", the package name and "\n", then for each file in
 * ascending code-unit order of its POSIX path relative to the package root: `<path>\n<byte length>\n<bytes>\n`.
 * Only bytes are hashed: no mtimes, modes or absolute paths, so two machines that build the same sources agree.
 */
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile, readdir, stat, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"

const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"']+)\1/g
const GENERATED = /(^|\/)buildId\.(js|d\.ts)$/
const CERTIFICATES = "dist/certificates/"
const DOMAIN = "xonava-adapter-build-id v1\n"

const toPosix = path => path.split(sep).join("/")

/** Resolves a relative specifier (`./x.js`, `../y/index.js`) to the module base path without extension, or null. */
function resolveBase(fromFile, specifier) {
  const stripped = specifier.replace(/\.js$/, "")
  const base = resolve(dirname(fromFile), stripped)
  if (existsSync(`${base}.js`) || existsSync(`${base}.d.ts`)) return base
  const indexBase = join(base, "index")
  if (existsSync(`${indexBase}.js`) || existsSync(`${indexBase}.d.ts`)) return indexBase
  throw new Error(`cannot resolve relative import ${specifier} from ${toPosix(fromFile)}`)
}

/** The module bases (absolute, no extension) reachable from the profile's entries, in discovery order. */
async function importClosure(distRoot, entries) {
  const bases = new Set()
  const queue = entries.map(entry => resolve(distRoot, entry))
  while (queue.length > 0) {
    const base = queue.shift()
    if (bases.has(base)) continue
    bases.add(base)
    for (const extension of [".js", ".d.ts"]) {
      const file = `${base}${extension}`
      if (!existsSync(file)) continue
      const text = await readFile(file, "utf8")
      for (const match of text.matchAll(RELATIVE_IMPORT)) queue.push(resolveBase(file, match[2]))
    }
  }
  return bases
}

async function filesUnder(directory) {
  const out = []
  for (const name of (await readdir(directory)).sort()) {
    const path = join(directory, name)
    if ((await stat(path)).isDirectory()) out.push(...(await filesUnder(path)))
    else out.push(path)
  }
  return out
}

/**
 * The sorted POSIX paths (relative to the package root) of the adapter's build-id file set.
 * Throws when the entries are missing or the closure reaches a generated or certificate file.
 */
export async function adapterBuildFiles(packageRoot, profile) {
  const distRoot = resolve(packageRoot, "dist")
  const paths = new Set()
  for (const base of await importClosure(distRoot, profile.entries)) {
    for (const extension of [".js", ".d.ts"]) {
      const file = `${base}${extension}`
      if (existsSync(file)) paths.add(toPosix(relative(packageRoot, file)))
    }
  }
  if (paths.size === 0) throw new Error(`${profile.packageName}: no built entry under dist/ (run the build first)`)
  for (const path of await filesUnder(resolve(packageRoot, "migrations", profile.migrations))) paths.add(toPosix(relative(packageRoot, path)))
  const sorted = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const path of sorted) {
    if (GENERATED.test(path) || path.startsWith(CERTIFICATES)) throw new Error(`${profile.packageName}: ${path} must not be part of the build id`)
  }
  return sorted
}

/** `{ buildId, files }` for one adapter. Deterministic over the bytes of `files`. */
export async function computeAdapterBuildId(packageRoot, profile) {
  const files = await adapterBuildFiles(packageRoot, profile)
  const hash = createHash("sha256")
  hash.update(DOMAIN)
  hash.update(`${profile.packageName}\n`)
  for (const path of files) {
    const bytes = await readFile(resolve(packageRoot, path))
    hash.update(`${path}\n${bytes.length}\n`)
    hash.update(bytes)
    hash.update("\n")
  }
  return { buildId: hash.digest("hex"), files }
}

/** Writes dist/<directory>/buildId.js and buildId.d.ts: the package name and build id a datasource binding imports. */
export async function writeBuildModule(packageRoot, profile, buildId, packageVersion) {
  const directory = resolve(packageRoot, "dist", profile.directory)
  const header = "// Generated by scripts/certification/writeAdapterBuildIds.mjs after the build. Not part of the adapter build id.\n"
  await writeFile(join(directory, "buildId.js"), `${header}export const ADAPTER_PACKAGE_NAME = ${JSON.stringify(profile.packageName)}\nexport const ADAPTER_PACKAGE_VERSION = ${JSON.stringify(packageVersion)}\nexport const ADAPTER_BUILD_ID = ${JSON.stringify(buildId)}\n`, "utf8")
  await writeFile(join(directory, "buildId.d.ts"), `${header}export declare const ADAPTER_PACKAGE_NAME: ${JSON.stringify(profile.packageName)}\nexport declare const ADAPTER_PACKAGE_VERSION: string\nexport declare const ADAPTER_BUILD_ID: string\n`, "utf8")
}
