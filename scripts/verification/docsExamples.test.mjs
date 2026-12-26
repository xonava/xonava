import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { GUIDES, examplesOf, promisedOutput, runGuideExamples } from "./docsExamples.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))

test("a guide's programs, the files they import and the results they promise are read from its ts blocks", () => {
  const { programs, files } = examplesOf("text\n```ts\n// database.ts\nexport const db = 1\n```\n```sh\nnpm\n```\n```ts\nconsole.log(1) // 1\nlog(2) // 2\n```\n")
  assert.deepEqual(files.map(({ file }) => file), ["database"])
  assert.deepEqual(programs.map(promisedOutput), [["1"]])
})

for (const name of Object.keys(GUIDES)) test(`the examples of ${name} compile, run and print what they say`, async () => {
  // Inside the workspace, so that `@xonava/*` resolves as it does for an application that installed the packages.
  // Under `artifacts`, which no check reads as source: the tests beside this one hash the source tree while it runs.
  const parent = join(root, "packages/testing/artifacts")
  await mkdir(parent, { recursive: true })
  const directory = await mkdtemp(join(parent, "docs-examples-"))
  try {
    await runGuideExamples(name, directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
