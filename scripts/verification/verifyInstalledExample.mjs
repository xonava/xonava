// Runs an example against the packages as an installed application receives them: `npm pack` of the three packages, installed
// from the tarballs into a fresh directory outside the workspace, then typecheck and tests there. It fails when a package's
// `files` or `exports` omit something the example needs (the migrations directory, a subpath). Build the packages first.
// Usage: node scripts/verification/verifyInstalledExample.mjs [example-directory-name]   (default hono-postgres; needs DATABASE_URL)
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const example = process.argv[2] ?? "hono-postgres"
const exampleRoot = join(root, "examples", example)
const work = mkdtempSync(join(tmpdir(), "xonava-installed-"))
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: "inherit", env: process.env })

try {
  const tarballs = {}
  mkdirSync(join(work, "tarballs"))
  for (const name of ["core", "adapters", "testing"]) {
    const out = execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", join(work, "tarballs"), "--json"], { cwd: join(root, "packages", name), encoding: "utf8" })
    tarballs[`@xonava/${name}`] = `file:${join(work, "tarballs", JSON.parse(out)[0].filename)}`
  }
  const app = join(work, "app")
  mkdirSync(app)
  for (const entry of ["src", "test", "migrations", "scripts", "tsconfig.json", "tsconfig.build.json", "vitest.config.ts"]) {
    try { cpSync(join(exampleRoot, entry), join(app, entry), { recursive: true }) } catch (error) { if (error.code !== "ENOENT") throw error }
  }
  const manifest = JSON.parse(readFileSync(join(exampleRoot, "package.json"), "utf8"))
  const rootManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  for (const section of ["dependencies", "devDependencies"]) {
    for (const name of Object.keys(manifest[section] ?? {})) if (tarballs[name]) manifest[section][name] = tarballs[name]
  }
  manifest.devDependencies = { ...manifest.devDependencies, typescript: rootManifest.devDependencies.typescript, "@types/node": rootManifest.devDependencies["@types/node"] }
  // @xonava/adapters depends on @xonava/core by version: take it from the tarball too.
  manifest.overrides = { "@xonava/core": tarballs["@xonava/core"] }
  writeFileSync(join(app, "package.json"), JSON.stringify(manifest, null, 2))
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], app)
  run("npx", ["tsc", "-p", "tsconfig.json", "--noEmit"], app)
  run("npm", ["run", "test:example"], app)
  console.log(`installed example verified: ${example} typechecks and passes its tests against the packed packages`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
