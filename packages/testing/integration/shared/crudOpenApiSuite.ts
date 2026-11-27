import { describe, expect, it } from "vitest"
import { generateOpenApiDocument } from "../../../adapters/src/openapi/index.js"
import { assertOpenApiMatchesHandlers } from "../../src/openapi/index.js"
import { buildCrudOpenApiApp, type CrudOpenApiDriver } from "./crudOpenApi.js"

/** Statuses no scenario of the behaviour check provokes: server faults, a denied capability and a rate limit. */
const NOT_PROVOKED = new Set(["403", "429", "500", "503", "504"])

/**
 * The OpenAPI document generated for the representative CRUD module matches the behaviour of the real handlers on this
 * database: the same routes, parameters, headers, status codes and body shapes the document states.
 */
export function defineCrudOpenApiSuite(label: string, driver: CrudOpenApiDriver): void {
  describe(`${label}: the OpenAPI document matches the CRUD handlers`, () => {
    it("describes every route the handlers serve, and the handlers answer as it says", async () => {
      const app = buildCrudOpenApiApp(driver)
      const document = generateOpenApiDocument(app.compiled, { title: "Widgets", version: "1.0.0", securitySchemes: { session: { type: "apiKey", in: "header", name: "x-test-session" } } })
      const report = await assertOpenApiMatchesHandlers(app.compiled, document, { fetch: app.fetch, authenticatedHeaders: app.authenticatedHeaders, fixtures: app.fixtures })
      // A create conflicts only through a reused Idempotency-Key, which suites with an accepting idempotency port do not provoke.
      expect(report.unexercised.filter((entry) => !NOT_PROVOKED.has(entry.status) && !(entry.status === "409" && entry.operationId.endsWith(".create")))).toEqual([])
      expect(new Set(report.observed.map((entry) => entry.status))).toEqual(new Set([200, 201, 400, 401, 404, 409, 413, 415, 428]))
    })
  })
}
