// prepack step of the three packages: copies the root CHANGELOG.md and the upgrade guide into the package being packed,
// so both are readable from node_modules. The copies are generated (gitignored); the root files are the only source.
// Relative links are rewritten to GitHub URLs, because their targets are not in the package.
// postpack removes them again (--clean): the release check refuses a run during which files under packages/ change.
// Usage (cwd = the package directory): node ../../scripts/release/packDocs.mjs [--clean]
import { mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import { dirname, join, posix, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const PACKED_DOCS = Object.freeze(["CHANGELOG.md", "docs/guides/upgrading.md"])
const REPOSITORY = "https://github.com/xonava/xonava/blob/main/"
const root = resolve(fileURLToPath(new URL("../..", import.meta.url)))

/** Rewrites each relative markdown link of `text`, a file at `sourcePath` (from the repository root), to its GitHub URL. */
export function absoluteLinks(text, sourcePath) {
  const rewrite = target => {
    if (target.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(target)) return target
    const resolved = posix.normalize(posix.join(posix.dirname(sourcePath), target))
    if (resolved.startsWith("..")) throw new Error(`${sourcePath} links outside the repository: ${target}`)
    return `${REPOSITORY}${resolved}`
  }
  let fenced = false
  return text.split("\n").map(line => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    if (fenced) return line
    return line
      .replace(/\]\(([^)\s]+)/g, (_, target) => `](${rewrite(target)}`)
      .replace(/^(\s*\[[^\]]+\]:\s+)(\S+)/, (_, label, target) => `${label}${rewrite(target)}`)
  }).join("\n")
}

/** Writes the packed copies under `packageRoot`. A missing source throws, so the pack fails. */
export async function copyPackedDocs(packageRoot, sourceRoot = root) {
  for (const path of PACKED_DOCS) {
    const text = await readFile(join(sourceRoot, path), "utf8")
    await mkdir(dirname(join(packageRoot, path)), { recursive: true })
    await writeFile(join(packageRoot, path), absoluteLinks(text, path), "utf8")
  }
}

/** Removes the copies and the directories made for them, unless a directory holds something else. */
export async function removePackedDocs(packageRoot) {
  for (const path of PACKED_DOCS) {
    await rm(join(packageRoot, path), { force: true })
    for (let directory = dirname(path); directory !== "."; directory = dirname(directory)) {
      try {
        await rmdir(join(packageRoot, directory))
      } catch (error) {
        if (error.code === "ENOENT") continue
        if (error.code === "ENOTEMPTY" || error.code === "EEXIST") break
        throw error
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await (process.argv.includes("--clean") ? removePackedDocs : copyPackedDocs)(resolve("."))
}
