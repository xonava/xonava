// Fails when a published package would not carry the changelog and the upgrade guide: each package must copy them in
// `prepack`, and `npm pack` must list them. It packs with --ignore-scripts after making the copies, so it does not rebuild,
// and removes the copies again.
import { execFileSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { copyPackedDocs, PACKED_DOCS, removePackedDocs } from "../release/packDocs.mjs"

const PREPACK_STEP = "node ../../scripts/release/packDocs.mjs"
const POSTPACK_STEP = `${PREPACK_STEP} --clean`
const root = resolve(fileURLToPath(new URL("../..", import.meta.url)))

export function packedViolations(manifest, packedPaths) {
  const violations = []
  if (!manifest.scripts?.prepack?.includes(PREPACK_STEP)) violations.push(`${manifest.name} prepack does not run "${PREPACK_STEP}"`)
  if (!manifest.scripts?.postpack?.includes(POSTPACK_STEP)) violations.push(`${manifest.name} postpack does not run "${POSTPACK_STEP}"`)
  for (const path of [...PACKED_DOCS, "README.md", "LICENSE"]) {
    if (!packedPaths.includes(path)) violations.push(`${manifest.name} would be published without ${path}`)
  }
  return violations
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const violations = []
  for (const name of ["core", "adapters", "testing"]) {
    const packageRoot = join(root, "packages", name)
    try {
      await copyPackedDocs(packageRoot)
      const out = execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], { cwd: packageRoot, encoding: "utf8", shell: process.platform === "win32" })
      const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"))
      violations.push(...packedViolations(manifest, JSON.parse(out)[0].files.map(file => file.path)))
    } finally {
      await removePackedDocs(packageRoot)
    }
  }
  if (violations.length > 0) {
    for (const violation of violations) console.error(violation)
    process.exit(1)
  }
  console.log(`packed files verified: all three packages carry ${PACKED_DOCS.join(" and ")}`)
}
