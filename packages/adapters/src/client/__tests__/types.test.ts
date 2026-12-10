import { describe, expect, expectTypeOf, it } from "vitest"
import { createCrudClient, type CrudCreateResult, type CrudDefaultListQuery, type CrudFailure, type CrudGetResult, type CrudListResult, type CrudUpdateResult } from "../index"
import { customResource, fakeFetch, json, orderResource, type OrderRow } from "./clientFixtures"

const ID = "00000000-0000-4000-8000-000000000001"
const noFetch = fakeFetch(json({}))
const client = createCrudClient({ orders: orderResource() }, { baseUrl: "https://api.test", fetch: noFetch.fetch })
const custom = createCrudClient({ orders: customResource() }, { baseUrl: "https://api.test", fetch: noFetch.fetch })

const getOrder = () => client.orders.get(ID)
const listOrders = () => client.orders.list()

// Compile-time contract: nothing here runs a request. `@ts-expect-error` lines fail typecheck if the call becomes legal.
function typeContract(): void {
  // A missing version is a type error on update and delete.
  // @ts-expect-error update needs { version }
  void client.orders.update("id", { name: "x" })
  // @ts-expect-error update needs { version } even when other options are given
  void client.orders.update("id", { name: "x" }, { idempotencyKey: "k" })
  // @ts-expect-error delete needs { version }
  void client.orders.delete("id")
  // @ts-expect-error the version is a number
  void client.orders.delete("id", { version: "3" })
  // @ts-expect-error create takes the entity's create body
  void client.orders.create({ name: 1 })
  // @ts-expect-error update takes the entity's update body
  void client.orders.update("id", { quantity: "many" }, { version: 1 })
  // @ts-expect-error an unknown resource
  void client.invoices
  // @ts-expect-error the default id is a string
  void client.orders.get(5)
  // @ts-expect-error a custom idParams types the id as its own type
  void custom.orders.get("7")
  // @ts-expect-error a custom listQuery requires its fields
  void custom.orders.list({})
  // @ts-expect-error a custom listQuery with a required field needs the query
  void custom.orders.list()
  // @ts-expect-error a custom listQuery has its own value types
  void custom.orders.list({ status: "archived" })
}
void typeContract

describe("typed client", () => {
  it("types record fields as optional and masked values as strings", () => {
    type Record = Extract<Awaited<ReturnType<typeof getOrder>>, { ok: true }>["data"]
    expectTypeOf<Record>().toHaveProperty("name")
    expectTypeOf<{}>().toExtend<Record>()
    expectTypeOf<Record["name"]>().toEqualTypeOf<string | undefined>()
    expectTypeOf<Record["quantity"]>().toEqualTypeOf<number | string | undefined>()
    expectTypeOf<Record["note"]>().toEqualTypeOf<string | null | undefined>()
  })

  it("returns a discriminated union that never throws for HTTP errors", () => {
    expectTypeOf<Awaited<ReturnType<typeof getOrder>>>().toEqualTypeOf<CrudGetResult<OrderRow>>()
    type Get = Awaited<ReturnType<typeof getOrder>>
    expectTypeOf<Extract<Get, { ok: false }>>().toEqualTypeOf<CrudFailure>()
    expectTypeOf<Extract<Get, { ok: false }>["error"]>().toEqualTypeOf<{ readonly code: string; readonly message: string; readonly details: unknown }>()
    expectTypeOf<Extract<Get, { ok: true }>["outcome"]>().toEqualTypeOf<"record">()
    expectTypeOf<Awaited<ReturnType<typeof listOrders>>>().toEqualTypeOf<CrudListResult<OrderRow>>()
  })

  it("models the outside-read-scope outcome as a union member of create and update and carries the key", () => {
    type Created = Extract<Awaited<ReturnType<typeof client.orders.create>>, { ok: true }>
    expectTypeOf<Created["outcome"]>().toEqualTypeOf<"record" | "outside-read-scope">()
    expectTypeOf<Extract<Created, { outcome: "outside-read-scope" }>["data"]["reason"]>().toEqualTypeOf<"CREATED_OUTSIDE_READ_SCOPE">()
    type Updated = Extract<Awaited<ReturnType<typeof client.orders.update>>, { ok: true }>
    expectTypeOf<Extract<Updated, { outcome: "outside-read-scope" }>["data"]["reason"]>().toEqualTypeOf<"UPDATED_OUTSIDE_READ_SCOPE">()
    expectTypeOf<Awaited<ReturnType<typeof client.orders.create>>["idempotencyKey"]>().toEqualTypeOf<string>()
    expectTypeOf<Awaited<ReturnType<typeof client.orders.delete>>["idempotencyKey"]>().toEqualTypeOf<string>()
    expectTypeOf(client.orders.create).returns.resolves.toEqualTypeOf<CrudCreateResult<OrderRow>>()
    expectTypeOf(client.orders.update).returns.resolves.toEqualTypeOf<CrudUpdateResult<OrderRow>>()
  })

  it("types the list query from the default schema, or from the entity's own listQuery schema", () => {
    expectTypeOf<Parameters<typeof client.orders.list>[0]>().toEqualTypeOf<CrudDefaultListQuery | undefined>()
    expectTypeOf<Parameters<typeof custom.orders.list>[0]>().toEqualTypeOf<{ status: "open" | "closed"; minQuantity?: number | undefined }>()
    expectTypeOf(custom.orders.get).parameter(0).toEqualTypeOf<number>()
    expect(true).toBe(true)
  })
})
