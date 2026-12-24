import { describe, expect, it } from "vitest"
import { defineBulk } from "../definition"
import { readBulkRows } from "../rows"

const entity = { name: "big_item", primaryKey: "id", fields: { id: { type: "string" }, sku: { type: "string" }, note: { type: "string" } } }
const definition = defineBulk({ moduleKey: "m", entity }, { import: { mode: "create", fields: ["sku", "note"], maxRows: 1_000_000, batchSize: 1, onError: "stop", maxBytes: 2 ** 30 } })

/** About `rows` * 200 bytes, generated as it is read, so the test itself holds no file. */
function* file(rows: number): Generator<Uint8Array> {
  const encoder = new TextEncoder()
  yield encoder.encode("sku,note\n")
  for (let start = 0; start < rows; start += 500) yield encoder.encode(Array.from({ length: Math.min(500, rows - start) }, (_, index) => `s${start + index},${"x".repeat(190)}\n`).join(""))
}

describe("memory", () => {
  it("does not grow with the size of the file", async () => {
    const rows = 300_000
    let seen = 0
    let early = 0
    let peak = 0
    const sample = (): number => {
      (globalThis as { gc?: () => void }).gc?.()
      return process.memoryUsage().heapUsed
    }
    for await (const row of readBulkRows(definition, file(rows), { format: "csv" })) {
      seen = row.row
      if (seen === 10_000) early = sample()
      if (seen % 50_000 === 0) peak = Math.max(peak, sample())
    }
    expect(seen).toBe(rows)
    // The file is about 60 MB; holding it, or its rows, would pass this many times over.
    expect(peak - early).toBeLessThan(40 * 1024 * 1024)
  }, 120_000)
})
