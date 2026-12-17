/**
 * Static check of declared differential base cases. The release check refuses any property that declares fewer than
 * DIFFERENTIAL_MIN_BASE_RUNS base cases, but it only sees that after a full multi-database run. This check reads the
 * `runs:` literals (including a `?? n` fallback) that differential suites pass to `forAll` / `forAllAsync`, so a pull
 * request learns about a too-small property in seconds. Runs given by a variable are not checked here.
 */
import { readdir, readFile } from "node:fs/promises"
import { join, relative } from "node:path"
import { DIFFERENTIAL_MIN_BASE_RUNS } from "./differentialSupport.mjs"

/** Directories holding the properties the release check certifies. The harness and its own tests are excluded. */
export const DIFFERENTIAL_DIRECTORIES = [
  "packages/core/src/__tests__/differential",
  "packages/adapters/src/http/__tests__/fuzz",
  "packages/testing/integration/shared",
]

const RUNS_LITERAL = /\bruns:\s*(?:[A-Za-z_$][\w$.?]*\s*\?\?\s*)?(\d[\d_]*)/g

async function listTypeScript(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const files = []
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await listTypeScript(path)))
    else if (entry.name.endsWith(".ts") && !/^harness(\.test)?\.ts$/.test(entry.name)) files.push(path)
  }
  return files
}

/** Every declared base-case literal below the minimum, as "file:line: runs N". */
export function lowRuns(source, file, minimum = DIFFERENTIAL_MIN_BASE_RUNS) {
  if (!/\bforAll(Async)?\s*\(/.test(source)) return []
  const found = []
  for (const match of source.matchAll(RUNS_LITERAL)) {
    const runs = Number(match[1].replaceAll("_", ""))
    if (runs < minimum) found.push(`${file}:${source.slice(0, match.index).split("\n").length}: runs ${runs}`)
  }
  return found
}

export async function scanDifferentialRuns(root, minimum = DIFFERENTIAL_MIN_BASE_RUNS) {
  const found = []
  for (const dir of DIFFERENTIAL_DIRECTORIES) {
    for (const file of await listTypeScript(join(root, dir))) found.push(...lowRuns(await readFile(file, "utf8"), relative(root, file), minimum))
  }
  return found
}
