import { describe, expect, expectTypeOf, it } from "vitest"
import { contractSchema as s } from "../../openapi/contractSchema"
import { defineRouteContract } from "../../openapi/routeContract"
import { archive, assignWarehouse, health, warehouseOptions } from "../../openapi/__tests__/contractFixtures"
import { createOperationClient, type OperationFailure, type OperationInput, type OperationResult, type OperationStandardCode } from "../index"
import { fakeFetch, json } from "./clientFixtures"

const ID = "00000000-0000-4000-8000-000000000001"
const noFetch = fakeFetch(json({}))
const client = createOperationClient({ assign: assignWarehouse, options: warehouseOptions, health, archive }, { baseUrl: "https://api.test", fetch: noFetch.fetch })
const optionalOnly = defineRouteContract({ operationId: "x.optional", method: "GET", path: "/x", query: { q: s.string().optional() }, output: s.object({}) })
const optionalClient = createOperationClient({ optionalOnly }, { baseUrl: "https://api.test", fetch: noFetch.fetch })
const versionedNoInput = defineRouteContract({ operationId: "x.touch", method: "POST", path: "/touch", output: s.object({}), idempotency: "required", versioned: true })
const versionedClient = createOperationClient({ versionedNoInput }, { baseUrl: "https://api.test", fetch: noFetch.fetch })

// Compile-time contract: nothing here runs a request. `@ts-expect-error` lines fail typecheck if the call becomes legal.
function typeContract(): void {
  // The input is inferred from the declaration.
  void client.assign({ params: { id: ID }, body: { warehouseId: ID } }, { version: 1 })
  void client.assign({ params: { id: ID }, body: { warehouseId: ID, note: null } }, { version: 1, idempotencyKey: "k" })
  // @ts-expect-error the path parameter is a string
  void client.assign({ params: { id: 5 }, body: { warehouseId: ID } }, { version: 1 })
  // @ts-expect-error a body field has its declared type
  void client.assign({ params: { id: ID }, body: { warehouseId: 5 } }, { version: 1 })
  // @ts-expect-error a body field the contract does not declare
  void client.assign({ params: { id: ID }, body: { warehouseId: ID, other: 1 } }, { version: 1 })
  // @ts-expect-error the body is required
  void client.assign({ params: { id: ID } }, { version: 1 })
  // @ts-expect-error the params are required
  void client.assign({ body: { warehouseId: ID } }, { version: 1 })
  // @ts-expect-error a versioned route needs its version
  void client.assign({ params: { id: ID }, body: { warehouseId: ID } })
  // @ts-expect-error the version is a number
  void client.assign({ params: { id: ID }, body: { warehouseId: ID } }, { version: "1" })
  // @ts-expect-error a route whose key is derived takes no idempotency key
  void client.archive({ params: { id: ID } }, { idempotencyKey: "k" })
  // @ts-expect-error a read takes no version
  void client.options({ query: { limit: 1 } }, { version: 1 })
  // @ts-expect-error a required query parameter
  void client.options({ query: { q: "x" } })
  // @ts-expect-error the query is required when one parameter is
  void client.options()
  // @ts-expect-error a query value has its declared type
  void client.options({ query: { limit: "5" } })
  // @ts-expect-error a route with no input takes no input argument
  void client.health({ query: {} })
  // @ts-expect-error an unknown operation
  void client.missing
  // An all-optional query makes the input optional.
  void optionalClient.optionalOnly()
  void optionalClient.optionalOnly({ query: { q: "x" } })
  void optionalClient.optionalOnly(undefined, { signal: new AbortController().signal })
  // A versioned route with no input still needs its version.
  void versionedClient.versionedNoInput({ version: 2 })
  // @ts-expect-error a versioned route needs its version even with no input
  void versionedClient.versionedNoInput()
}
void typeContract

describe("the client's types come from the contract", () => {
  it("types the input of each call", () => {
    expectTypeOf<OperationInput<typeof assignWarehouse>>().toEqualTypeOf<{ readonly params: { id: string }; readonly body: { warehouseId: string; note?: string | null } }>()
    expectTypeOf<OperationInput<typeof warehouseOptions>>().toEqualTypeOf<{ readonly query: { limit: number; q?: string } }>()
    expectTypeOf<OperationInput<typeof health>>().toEqualTypeOf<{}>()
    expectTypeOf<OperationInput<typeof optionalOnly>>().toEqualTypeOf<{ readonly query?: { q?: string } }>()
  })

  it("types the result: the output on success, the declared codes on failure, and the key only for a required policy", () => {
    type Assign = Awaited<ReturnType<typeof client.assign>>
    expectTypeOf<Assign>().toEqualTypeOf<OperationResult<typeof assignWarehouse>>()
    // Never called: the narrowing below is checked by the compiler.
    const narrow = (result: Assign): void => {
      if (result.ok) {
        expectTypeOf(result.data).toEqualTypeOf<{ id: string; warehouseId: string; version: number }>()
        expectTypeOf(result.outcome).toEqualTypeOf<"ok">()
      } else {
        expectTypeOf(result.error.code).toEqualTypeOf<OperationFailure<"ORDER_NOT_FOUND" | "WAREHOUSE_INACTIVE">["error"]["code"]>()
        const code: OperationStandardCode | "ORDER_NOT_FOUND" | "WAREHOUSE_INACTIVE" | "UNEXPECTED_RESPONSE" = result.error.code
        void code
        // @ts-expect-error a code the contract does not declare
        const unknown: typeof result.error.code = "SOMETHING_ELSE"
        void unknown
      }
      expectTypeOf(result.idempotencyKey).toEqualTypeOf<string>()
    }
    void narrow
    type Archive = Awaited<ReturnType<typeof client.archive>>
    expectTypeOf<Archive>().not.toHaveProperty("idempotencyKey")
    type Health = Awaited<ReturnType<typeof client.health>>
    expectTypeOf<Extract<Health, { ok: true }>["data"]>().toEqualTypeOf<{ status: "ok" | "degraded" }>()
    expect(true).toBe(true)
  })
})
