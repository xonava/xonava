import { execFileSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const root = resolve(fileURLToPath(new URL("../..", import.meta.url)))

/** Runs `npm pack` for the built packages and returns the `file:` specifier of each, by package name. */
export function packPackages(names, destination) {
  mkdirSync(destination, { recursive: true })
  return Object.fromEntries(names.map((name) => {
    const out = execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", destination, "--json"], { cwd: join(root, "packages", name), encoding: "utf8" })
    return [`@xonava/${name}`, `file:${join(destination, JSON.parse(out)[0].filename)}`]
  }))
}

/** Installs without install scripts, as the checks do everywhere. */
export const installPacked = (directory) => execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: directory, stdio: "inherit" })
