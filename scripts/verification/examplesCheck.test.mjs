/**
 * Unit tests for the rules in examplesCheck.mjs: each rule must be able to fail, or `npm run verify:examples` proves nothing.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { extractRegion, guideProblems, importProblems, manifestProblems, sharedFileProblems } from "./examplesCheck.mjs"

const entries = new Map([
  ["@xonava/core", new Set([".", "./domain", "./persistence"])],
  ["@xonava/adapters", new Set([".", "./http", "./drizzle-pg"])],
  ["@xonava/testing", new Set([".", "./abac"])],
])
const declared = new Set(["@xonava/core", "@xonava/adapters", "hono", "pg"])
const check = (source, file = "src/app.ts") => importProblems({ file, source, entries, declared })

describe("example imports", () => {
  it("accepts public exports, declared dependencies, node: builtins and files inside the example", () => {
    assert.deepEqual(check(`import { a } from "@xonava/core/domain"\nimport { Hono } from "hono"\nimport { readFile } from "node:fs/promises"\nimport { b } from "./b.js"\nexport * from "../src/c.js"`, "src/app.ts"), [])
  })

  it("refuses a subpath that is not in the package's exports map", () => {
    assert.match(check(`import { x } from "@xonava/core/dist/domain/index.js"`)[0], /not a public export/)
    assert.match(check(`import { x } from "@xonava/adapters/src/http/index"`)[0], /not a public export/)
    assert.match(check(`import { x } from "@xonava/core/security"`)[0], /not a public export/)
    assert.match(check(`import("@xonava/adapters/drizzle-mysql")`)[0], /not a public export/)
    assert.match(check(`const x = require("@xonava/core/internal")`)[0], /not a public export/)
    assert.match(check(`export { x } from "@xonava/core/internal"`)[0], /not a public export/)
  })

  it("refuses a package the repository does not have and a package.json that omits one", () => {
    assert.match(check(`import { x } from "@xonava/other"`)[0], /not a package of this repository/)
    assert.match(check(`import { x } from "@xonava/testing/abac"`)[0], /does not declare/)
  })

  it("refuses relative imports that leave the example, in any spelling", () => {
    assert.match(check(`import { x } from "../../../packages/core/src/domain"`)[0], /leaves the example/)
    assert.match(check(`import { x } from "../../../x.js"`, "test/a/b.ts")[0], /leaves the example/)
    assert.deepEqual(check(`import { x } from "../src/x.js"`, "test/a.ts"), [])
  })

  it("refuses string literals that reach into the repository's packages", () => {
    assert.match(check(`const dir = join(here, "..", "..", "packages/adapters/migrations")`)[0], /reaches into the repository's packages/)
    assert.match(check(`const dir = "node_modules/@xonava/adapters/dist"`)[0], /reaches into the repository's packages/)
    assert.match(check(`import { resolve } from "node:module"; createRequire(url).resolve("@xonava/adapters/dist/index.js")`)[0], /not a public export/)
    assert.deepEqual(check(`createRequire(url).resolve("@xonava/adapters")`), [])
  })

  it("refuses undeclared dependencies and builtins imported without the node: prefix", () => {
    assert.match(check(`import { x } from "left-pad"`)[0], /does not declare/)
    assert.match(check(`import { x } from "left-pad/lib/x"`)[0], /"left-pad".*does not declare/)
    assert.match(check(`import { readFile } from "fs/promises"`)[0], /node:fs/)
    assert.deepEqual(check(`import pg from "pg"`), [])
  })
})

const manifest = () => ({
  name: "@xonava-examples/demo",
  private: true,
  scripts: { "build:example": "x", "typecheck:example": "x", "test:example": "x" },
  dependencies: { "@xonava/core": "*", hono: "4.13.24" },
  devDependencies: { vitest: "^5.1.2" },
})
const manifestCheck = (m, over = {}) => manifestProblems({ directory: "demo", manifest: m, rootWorkspaces: ["examples/demo"], changesetIgnore: ["@xonava-examples/*"], ...over })

describe("example manifests", () => {
  it("accepts a private, pinned, workspace-linked example", () => assert.deepEqual(manifestCheck(manifest()), []))

  it("refuses an example that could be published", () => {
    assert.match(manifestCheck({ ...manifest(), private: false })[0], /private/)
    assert.match(manifestCheck({ ...manifest(), publishConfig: { registry: "x" } })[0], /publishConfig/)
    assert.match(manifestCheck({ ...manifest(), files: ["dist"] })[0], /"files"/)
    assert.match(manifestCheck({ ...manifest(), name: "@xonava/demo" })[0], /name must start with/)
  })

  it("refuses an example the changeset config does not ignore or the workspace list omits", () => {
    assert.match(manifestCheck(manifest(), { changesetIgnore: [] })[0], /ignore/)
    assert.match(manifestCheck(manifest(), { rootWorkspaces: [] })[0], /workspaces/)
  })

  it("refuses unpinned libraries, a pinned framework link and scripts the root runs for every workspace", () => {
    assert.match(manifestCheck({ ...manifest(), dependencies: { hono: "^4.0.0" } })[0], /pinned to an exact version/)
    assert.match(manifestCheck({ ...manifest(), dependencies: { "@xonava/core": "0.9.0" } })[0], /must be "\*"/)
    assert.match(manifestCheck({ ...manifest(), scripts: { ...manifest().scripts, test: "vitest" } })[0], /"test:example"/)
    const { "build:example": _omitted, ...scripts } = manifest().scripts
    assert.match(manifestCheck({ ...manifest(), scripts })[0], /missing script "build:example"/)
  })
})

describe("regions", () => {
  const source = ["a", "// --8<-- one", "  x", "    y", "", "  z", "// --8<-- end", "b", "// --8<-- two", "w", "// --8<-- end"].join("\n")
  it("extracts a region without its markers and removes the common indentation", () => {
    assert.equal(extractRegion(source, "one"), "x\n  y\n\nz")
    assert.equal(extractRegion(source, "two"), "w")
  })
  it("returns undefined for a region that is absent or never closed", () => {
    assert.equal(extractRegion(source, "three"), undefined)
    assert.equal(extractRegion("// --8<-- open\nx", "open"), undefined)
  })
})

const files = { "demo/src/a.ts": "// --8<-- part\nexport const a = 1\n// --8<-- end\nexport const hidden = 2\n", "demo/sql.sql": "SELECT 1;\n" }
const manifests = { demo: { dependencies: { "@xonava/core": "*", hono: "1.0.0" }, devDependencies: { vitest: "5.0.0" } } }
const guide = (markdown) => guideProblems({ guide: "g.md", markdown, readExample: (path) => files[path], manifestOf: (directory) => manifests[directory] })
const ts = (marker, body) => `${marker}\n\`\`\`ts\n${body}\n\`\`\`\n`

describe("guide blocks", () => {
  it("accepts blocks equal to their example region or file, and ignores unchecked languages", () => {
    assert.deepEqual(guide(`${ts("<!-- example: demo/src/a.ts#part -->", "export const a = 1")}\n<!-- example: demo/sql.sql -->\n\`\`\`sql\nSELECT 1;\n\`\`\`\n\n\`\`\`sh\nnpm start\n\`\`\`\n`), [])
  })

  it("refuses a ts block that names no example", () => {
    assert.match(guide("```ts\nconst x = 1\n```\n")[0], /needs an <!-- example/)
    assert.match(guide(`Some text\n\n\`\`\`sql\nSELECT 1;\n\`\`\`\n`)[0], /needs an <!-- example/)
  })

  it("refuses a block that drifted from its example", () => {
    assert.match(guide(ts("<!-- example: demo/src/a.ts#part -->", "export const a = 2"))[0], /differs from examples\/demo\/src\/a\.ts#part/)
    assert.match(guide(ts("<!-- example: demo/src/a.ts#part -->", "export const a = 1\nexport const hidden = 2"))[0], /differs/)
  })

  it("refuses a marker that names a missing file or region", () => {
    assert.match(guide(ts("<!-- example: demo/src/missing.ts#part -->", "x"))[0], /does not exist/)
    assert.match(guide(ts("<!-- example: demo/src/a.ts#nope -->", "x"))[0], /no region "nope"/)
  })

  it("holds an install command to the dependencies the example declares", () => {
    assert.deepEqual(guide("<!-- install: demo dependencies -->\n```sh\nnpm install --save-exact @xonava/core hono\n```\n"), [])
    assert.deepEqual(guide("<!-- install: demo devDependencies -->\n```sh\nnpm install --save-dev --save-exact vitest\n```\n"), [])
    assert.match(guide("<!-- install: demo dependencies -->\n```sh\nnpm install --save-exact @xonava/core\n```\n")[0], /install command must be/)
    assert.match(guide("<!-- install: other dependencies -->\n```sh\nnpm install x\n```\n")[0], /no example other/)
  })

  it("does not treat a marker separated by other text as the block's marker", () => {
    assert.match(guide("<!-- example: demo/src/a.ts#part -->\n\nText in between.\n\n```ts\nexport const a = 1\n```\n")[0], /needs an <!-- example/)
  })
})

describe("shared files", () => {
  const read = (map) => (path) => map[path]
  const same = Object.fromEntries(["authorization", "session", "completeTask"].flatMap((name) => ["a", "b"].map((dir) => [`${dir}/src/${name}.ts`, `// ${name}`])))
  it("accepts identical domain files", () => assert.deepEqual(sharedFileProblems({ readExample: read(same), directories: ["a", "b"] }), []))
  it("refuses a file that differs or is missing", () => {
    assert.match(sharedFileProblems({ readExample: read({ ...same, "b/src/session.ts": "// other" }), directories: ["a", "b"] })[0], /differs between a and b/)
    const { "b/src/completeTask.ts": _gone, ...missing } = same
    assert.match(sharedFileProblems({ readExample: read(missing), directories: ["a", "b"] })[0], /missing/)
  })
})
