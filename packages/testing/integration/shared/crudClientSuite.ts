import { describe, expect, it } from "vitest"
import { createCrudClient } from "../../../adapters/src/client/index.js"
import { buildCrudOpenApiApp, type CrudOpenApiDriver } from "./crudOpenApi.js"

/**
 * The typed client drives the real CRUD router on a real database: create, get, list, update and delete; a retried create with
 * the same Idempotency-Key replays the first result and the handler runs once; a stale version is an `ok: false` 409 result.
 * With `replay: false` the driver's idempotency port accepts every key without remembering it, so the checks that need a
 * replay (and a key reused with another body) are skipped; everything else runs.
 */
export function defineCrudClientSuite(label: string, driver: CrudOpenApiDriver, options: { readonly replay?: boolean } = {}): void {
  const replay = options.replay ?? true
  const itReplay = replay ? it : it.skip
  describe(`${label}: the typed client against the CRUD router`, () => {
    let creates = 0
    const app = buildCrudOpenApiApp({ ...driver, onCreateCommitted: () => { creates += 1 } })
    const client = createCrudClient({ widgets: app.compiled.resources[0]! }, {
      baseUrl: "http://crud.test",
      fetch: (url, init) => app.fetch(new Request(url, init)),
      headers: app.authenticatedHeaders,
    })
    const widget = (name: string) => ({ name, status: "open" as const, quantity: 3, active: true })
    const created = async (name: string) => {
      const result = await client.widgets.create(widget(name))
      if (!result.ok || result.outcome !== "record") throw new Error(`create failed: ${JSON.stringify(result)}`)
      return { id: result.data.id as string, version: result.data.version as number, key: result.idempotencyKey }
    }

    it("creates, gets, lists, updates and deletes a record", async () => {
      const result = await client.widgets.create(widget("lifecycle"))
      expect(result).toMatchObject({ ok: true, status: 201, outcome: "record", data: { name: "lifecycle", status: "open", quantity: 3, active: true } })
      if (!result.ok || result.outcome !== "record") throw new Error("unreachable")
      const { id, version } = result.data as { id: string; version: number }
      expect(typeof version).toBe("number")

      const got = await client.widgets.get(id)
      expect(got).toMatchObject({ ok: true, status: 200, outcome: "record", data: { id, name: "lifecycle", version } })

      const listed = await client.widgets.list({ page: 1, pageSize: 100, sorting: [{ id: "name" }], filters: { search: "lifecycle" }, fields: ["id", "name"] })
      expect(listed.ok).toBe(true)
      if (!listed.ok) throw new Error("unreachable")
      expect(listed.data.rows).toEqual([{ id, name: "lifecycle" }])

      const updated = await client.widgets.update(id, { name: "renamed", quantity: 9 }, { version })
      expect(updated).toMatchObject({ ok: true, status: 200, outcome: "record", data: { id, name: "renamed", quantity: 9, version: version + 1 } })

      const deleted = await client.widgets.delete(id, { version: version + 1 })
      expect(deleted).toMatchObject({ ok: true, status: 200, outcome: "deleted", data: { message: "Deleted" } })
      expect(await client.widgets.get(id)).toMatchObject({ ok: false, status: 404, error: { code: "NOT_FOUND" } })
    })

    itReplay("replays a retried create with the same Idempotency-Key: the same id, and the handler ran once", async () => {
      const before = creates
      const first = await client.widgets.create(widget("replayed"))
      expect(first.ok).toBe(true)
      if (!first.ok || first.outcome !== "record") throw new Error("unreachable")
      const retry = await client.widgets.create(widget("replayed"), { idempotencyKey: first.idempotencyKey })
      expect(retry).toMatchObject({ ok: true, outcome: "record", idempotencyKey: first.idempotencyKey })
      if (!retry.ok || retry.outcome !== "record") throw new Error("unreachable")
      expect(retry.data.id).toBe(first.data.id)
      expect(creates - before).toBe(1)
      const listed = await client.widgets.list({ filters: { search: "replayed" }, pageSize: 100 })
      expect(listed.ok && listed.data.rows.length).toBe(1)
      // A new key is a new write.
      const other = await client.widgets.create(widget("replayed"))
      expect(other.ok && other.outcome === "record" && other.data.id).not.toBe(first.data.id)
    })

    itReplay("answers a reused key with a different body as an ok:false result, not an exception", async () => {
      const first = await client.widgets.create(widget("key-reuse"))
      const reused = await client.widgets.create({ ...widget("key-reuse"), quantity: 99 }, { idempotencyKey: first.idempotencyKey })
      expect(reused).toMatchObject({ ok: false, status: 409, error: { code: "CONFLICT" } })
    })

    itReplay("replays a retried update and delete with the same key", async () => {
      const { id, version } = await created("write-replay")
      const first = await client.widgets.update(id, { quantity: 4 }, { version })
      const replay = await client.widgets.update(id, { quantity: 4 }, { version, idempotencyKey: first.idempotencyKey })
      expect(replay).toMatchObject({ ok: true, data: { quantity: 4, version: version + 1 } })
      const removed = await client.widgets.delete(id, { version: version + 1 })
      const removedAgain = await client.widgets.delete(id, { version: version + 1, idempotencyKey: removed.idempotencyKey })
      expect(removed.ok).toBe(true)
      expect(removedAgain).toMatchObject({ ok: true, outcome: "deleted" })
    })

    it("answers a stale version with ok:false and 409", async () => {
      const { id, version } = await created("stale")
      expect(await client.widgets.update(id, { quantity: 5 }, { version })).toMatchObject({ ok: true })
      const staleUpdate = await client.widgets.update(id, { quantity: 6 }, { version })
      expect(staleUpdate).toMatchObject({ ok: false, status: 409 })
      const staleDelete = await client.widgets.delete(id, { version })
      expect(staleDelete).toMatchObject({ ok: false, status: 409 })
      expect(await client.widgets.get(id)).toMatchObject({ ok: true, data: { quantity: 5, version: version + 1 } })
    })

    it("answers an invalid body with ok:false and the validation details", async () => {
      const result = await client.widgets.create({ ...widget("invalid"), quantity: "many" } as never)
      expect(result).toMatchObject({ ok: false, status: 400, error: { code: "VALIDATION_ERROR" } })
      if (result.ok) throw new Error("unreachable")
      expect(Array.isArray(result.error.details)).toBe(true)
    })

    it("answers a caller without a session with ok:false and 401", async () => {
      const anonymous = createCrudClient({ widgets: app.compiled.resources[0]! }, { baseUrl: "http://crud.test", fetch: (url, init) => app.fetch(new Request(url, init)) })
      expect(await anonymous.widgets.list()).toMatchObject({ ok: false, status: 401, error: { code: "UNAUTHORIZED" } })
    })
  })
}
