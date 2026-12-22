import assert from "node:assert/strict"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { ACTION_PATH, actionViolations, declarationViolations, runningNpmViolations, workflowViolations } from "./toolchainPolicy.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const good = `name: x
jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@abc
      - uses: ./.github/actions/setup-toolchain
      - run: npm ci
  other:
    runs-on: ubuntu-latest
    steps:
      - uses: github/codeql-action/init@abc
`

describe("toolchain declaration", () => {
  it("accepts an exact npm version at or above the trusted publishing floor", () => {
    assert.deepEqual(declarationViolations({ packageManager: "npm@11.21.3" }), [])
    assert.deepEqual(declarationViolations({ packageManager: "npm@11.5.1" }), [])
    assert.deepEqual(declarationViolations({ packageManager: "npm@12.0.0" }), [])
  })
  it("refuses a missing, ranged, other-manager or too old declaration", () => {
    for (const packageManager of [undefined, "npm@^11.5.1", "npm@11", "pnpm@9.0.0", "npm@10.9.9", "npm@11.5.0", "npm@11.21.3+sha512.abc", 11]) {
      assert.equal(declarationViolations({ packageManager }).length, 1, String(packageManager))
    }
  })
})

describe("workflow policy", () => {
  it("accepts jobs that use the shared action before npm, and jobs that never run npm", () => {
    assert.deepEqual(workflowViolations("w.yml", good), [])
  })
  it("refuses actions/setup-node used directly", () => {
    assert.equal(workflowViolations("w.yml", good.replace("./.github/actions/setup-toolchain", "actions/setup-node@abc\n        with:\n          node-version: 22\n      - uses: ./.github/actions/setup-toolchain")).length, 1)
  })
  it("refuses a workflow that installs or names an npm version itself", () => {
    assert.equal(workflowViolations("w.yml", good.replace("npm ci", "npm install -g npm@11.21.3")).filter((line) => /npm version/.test(line)).length, 1)
    assert.equal(workflowViolations("w.yml", good.replace("npm ci", "npx -y npm@10 ci")).filter((line) => /npm version/.test(line)).length, 1)
  })
  it("refuses a job that runs npm or node without the shared action, or before it", () => {
    assert.match(workflowViolations("w.yml", good.replace("      - uses: ./.github/actions/setup-toolchain\n", "")).join(), /job "ci" runs npm or node without/)
    assert.match(workflowViolations("w.yml", good.replace("      - uses: ./.github/actions/setup-toolchain\n      - run: npm ci", "      - run: npm ci\n      - uses: ./.github/actions/setup-toolchain")).join(), /before/)
  })
  it("ignores a version named only in a comment", () => {
    assert.deepEqual(workflowViolations("w.yml", good.replace("      - run: npm ci", "      # npm@11.21.3 is declared in package.json\n      - run: npm ci")), [])
  })
  it("holds for every workflow in this repository", async () => {
    const directory = join(root, ".github/workflows")
    for (const file of (await readdir(directory)).filter((name) => name.endsWith(".yml"))) {
      assert.deepEqual(workflowViolations(file, await readFile(join(directory, file), "utf8")), [], file)
    }
  })
})

describe("shared action and running npm", () => {
  it("the shared action reads the declared version and names none", async () => {
    assert.deepEqual(actionViolations(await readFile(join(root, ACTION_PATH), "utf8")), [])
  })
  it("refuses an action that hard-codes a version or skips the check", async () => {
    const text = await readFile(join(root, ACTION_PATH), "utf8")
    assert.ok(actionViolations(text.replace('"npm@${version}"', "npm@11.21.3")).length > 0)
    assert.ok(actionViolations(text.replace(/\n\s*test .*\n/, "\n")).length > 0)
    assert.ok(actionViolations(text.replaceAll("packageManager", "x")).length > 0)
  })
  it("fails a job whose npm is not the declared one (a lockfile npm 10 accepts and publish refuses)", () => {
    assert.deepEqual(runningNpmViolations("11.21.3", "11.21.3"), [])
    assert.equal(runningNpmViolations("11.21.3", "10.9.9").length, 1)
  })
})
