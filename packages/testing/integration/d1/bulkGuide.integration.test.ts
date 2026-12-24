import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { createJobRegistry } from "@xonava/core/execution"
import { createItemBulk } from "../../tests/bulkGuideExample.js"
import { bulkApp } from "../shared/bulk.js"

/** The example of docs/guides/bulk-import-export.md is the code that runs here. */
describe("bulk import and export guide", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")

  it("shows exactly the example", () => {
    const blocks = [...read("../../../../docs/guides/bulk-import-export.md").matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]!)
    expect(blocks.length).toBeGreaterThan(0)
    const example = read("../../tests/bulkGuideExample.ts")
    for (const block of blocks) expect(example, `guide block not found in bulkGuideExample.ts:\n${block}`).toContain(block)
  })

  it("wires a route and a job for every operation", () => {
    const app = bulkApp({ idempotencyPort: (() => undefined) as never, jobs: () => ({}) as never, progress: () => ({}) as never, provider: () => ({}) as never, reset: async () => undefined })
    const registry = createJobRegistry()
    const { routes, paths } = createItemBulk(app.entity as never, app.runtime, { objects: app.objects, jobs: {} as never, progress: {} as never, resolveSession: () => Promise.resolve(null) }, registry)
    expect(registry.list().map((entry) => entry.definition.type).sort()).toEqual(["bulk.cleanup.bulk.items", "bulk.export.bulk.items", "bulk.import.bulk.items"])
    const documented = Object.entries(paths).flatMap(([path, operations]) => Object.keys(operations).map((method) => `${method.toUpperCase()} ${path}`))
    expect(Object.keys(routes).sort()).toEqual(documented.sort())
    for (const handler of Object.values(routes)) expect(typeof handler).toBe("function")
  })
})
