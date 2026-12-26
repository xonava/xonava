// Runs every program of the guides for one domain on its own the way a reader does: in an empty directory outside the workspace,
// after the `npm install` line of that guide, with the packages packed as they are published. Build the packages first.
// Usage: node scripts/verification/verifyStandaloneExamples.mjs
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GUIDES, runGuideExamples } from "./docsExamples.mjs"
import { installPacked, packPackages, root } from "./packedPackages.mjs"

const work = mkdtempSync(join(tmpdir(), "xonava-standalone-"))
try {
  const tarballs = packPackages(["core", "adapters"], join(work, "tarballs"))
  /** Other packages at the version this repository is tested with. */
  const versionOf = (name) => tarballs[name] ?? JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version
  for (const guide of Object.keys(GUIDES)) {
    const line = /^npm install (.+)$/m.exec(readFileSync(join(root, "docs/guides", guide), "utf8"))?.[1]
    assert.ok(line, `${guide} has no npm install line`)
    const app = join(work, guide.replace(/\.md$/, ""))
    mkdirSync(app)
    const dependencies = Object.fromEntries(line.split(" ").map((name) => [name, versionOf(name)]))
    writeFileSync(join(app, "package.json"), JSON.stringify({ private: true, type: "module", dependencies, overrides: { "@xonava/core": tarballs["@xonava/core"] } }, null, 2))
    installPacked(app)
    console.log(`${guide}: ${await runGuideExamples(guide, join(app, "examples"))} programs run against the packed packages (${line})`)
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
