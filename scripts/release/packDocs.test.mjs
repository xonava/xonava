import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { packedViolations } from "../verification/verifyPackedFiles.mjs"
import { absoluteLinks, copyPackedDocs, PACKED_DOCS } from "./packDocs.mjs"

const manifest = { name: "@xonava/core", scripts: { prepack: "npm run build && node ../../scripts/release/packDocs.mjs" } }
const complete = [...PACKED_DOCS, "README.md", "LICENSE"]

describe("packed documentation", () => {
  it("accepts a package that carries every file", () => assert.deepEqual(packedViolations(manifest, complete), []))

  it("fails for each missing file and for a missing prepack step", () => {
    for (const missing of complete) {
      assert.match(packedViolations(manifest, complete.filter(path => path !== missing)).join(), new RegExp(`without ${missing}`))
    }
    assert.match(packedViolations({ ...manifest, scripts: { prepack: "npm run build" } }, complete).join(), /prepack does not run/)
  })

  it("rewrites relative links only", () => {
    const text = "[a](../spec/x.md#y) [b](#here) [c](https://example.com) \n[d]: ../KNOWN-LIMITATIONS.md\n```\n[e](f.md)\n```"
    assert.equal(absoluteLinks(text, "docs/guides/upgrading.md"),
      "[a](https://github.com/xonava/xonava/blob/main/docs/spec/x.md#y) [b](#here) [c](https://example.com) \n[d]: https://github.com/xonava/xonava/blob/main/docs/KNOWN-LIMITATIONS.md\n```\n[e](f.md)\n```")
    assert.throws(() => absoluteLinks("[a](../x.md)", "CHANGELOG.md"), /outside the repository/)
  })

  it("copies both files and fails when a source is missing", async () => {
    const work = await mkdtemp(join(tmpdir(), "xonava-packdocs-"))
    try {
      const source = join(work, "source")
      await mkdir(join(source, "docs/guides"), { recursive: true })
      await writeFile(join(source, "CHANGELOG.md"), "[g](docs/guides/upgrading.md)")
      await assert.rejects(copyPackedDocs(join(work, "package"), source), /ENOENT/)
      await writeFile(join(source, "docs/guides/upgrading.md"), "text")
      await copyPackedDocs(join(work, "package"), source)
      assert.equal(await readFile(join(work, "package/CHANGELOG.md"), "utf8"), "[g](https://github.com/xonava/xonava/blob/main/docs/guides/upgrading.md)")
    } finally {
      await rm(work, { recursive: true, force: true })
    }
  })
})
