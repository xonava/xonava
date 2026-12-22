// Fails when the project starter's committed templates no longer match the examples they are rendered from.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { GENERATED_PATH, renderStarterTemplates, repoRoot } from "../starter/starterTemplates.mjs"

const committed = readFileSync(join(repoRoot, GENERATED_PATH), "utf8")
if (committed !== renderStarterTemplates(repoRoot)) {
  console.error(`${GENERATED_PATH} is stale: the examples changed. Fix: run npm run generate:starter and commit the result.`)
  process.exit(1)
}
console.log("starter templates verified: the committed copy matches the examples")
