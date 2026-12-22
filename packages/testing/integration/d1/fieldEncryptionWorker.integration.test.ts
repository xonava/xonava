import { build } from "esbuild"
import { convertV4MiniflareOptions, Miniflare } from "miniflare"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createFieldEncryption } from "@xonava/core/encryption"

const context = { entity: "doc", field: "secret", tenantId: "t1", recordId: "r1" }
const keys = { currentKey: async () => ({ id: "v1", material: new Uint8Array(32).fill(7) }), keyById: async () => ({ id: "v1", material: new Uint8Array(32).fill(7) }) }

const WORKER = `
import { createFieldEncryption } from "@xonava/core/encryption"
const key = async () => ({ id: "v1", material: new Uint8Array(32).fill(7) })
const encryption = createFieldEncryption({ keys: { currentKey: key, keyById: key } })
export default {
  async fetch(request) {
    const { context, envelope } = await request.json()
    const session = encryption.session()
    return Response.json({
      opened: await session.decrypt(context, envelope),
      sealed: await session.encrypt(context, "from the worker"),
      index: await session.blindIndex(context, "value"),
    })
  },
}
`

/** Field encryption inside workerd, without Node compatibility: what a Worker seals, Node opens, and the reverse. */
describe("field encryption on Cloudflare Workers", () => {
  let worker: Miniflare
  beforeAll(async () => {
    const bundled = await build({ stdin: { contents: WORKER, resolveDir: fileURLToPath(new URL("../..", import.meta.url)), loader: "js" }, bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], conditions: ["workerd", "import"], write: false })
    worker = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundled.outputFiles[0]!.text, compatibilityDate: "2025-09-01" }))
  })
  afterAll(async () => { await worker?.dispose() })

  it("interoperates with Node", async () => {
    const node = createFieldEncryption({ keys }).session()
    const response = await worker.dispatchFetch("http://worker/", { method: "POST", body: JSON.stringify({ context, envelope: await node.encrypt(context, "from node") }) })
    expect(response.status).toBe(200)
    const result = await response.json() as { opened: string; sealed: string; index: string }
    expect(result.opened).toBe("from node")
    await expect(node.decrypt(context, result.sealed)).resolves.toBe("from the worker")
    expect(result.index).toBe(await node.blindIndex(context, "value"))
  })
})
