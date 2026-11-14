import { ForbiddenError, ConfigurationError } from "../../domain"
import { describe, expect, expectTypeOf, it } from "vitest"
import {
  defineInfrastructureRawDataAccess,
  defineOperationDataAccess,
  issueRawDataAccessGrant,
  openRawDataAccess,
  createOperationContext,
  type RawDataAccessGrant,
  type BaseOperationDefinition,
  type InfrastructureRawDataAccessCapability,
} from "../index"

describe("operation data-access declarations", () => {
  it("creates an immutable declared resource envelope", () => {
    const declaration = defineOperationDataAccess({
      kind: "declared",
      datasourceKey: "primary",
      resources: [
        { kind: "entity", key: "orders", access: "write" },
        { kind: "read-model", key: "customer-summary", access: "read" },
      ],
    })

    expect(Object.isFrozen(declaration)).toBe(true)
    expect(Object.isFrozen(declaration.resources)).toBe(true)
    expect(Object.isFrozen(declaration.resources[0])).toBe(true)
  })

  it("rejects empty and duplicate resource authority", () => {
    expect(() => defineOperationDataAccess({ kind: "declared", datasourceKey: "primary", resources: [] })).toThrow("at least one resource")
    expect(() => defineOperationDataAccess({
      kind: "declared",
      datasourceKey: "primary",
      resources: [
        { kind: "entity", key: "orders", access: "read" },
        { kind: "entity", key: "orders", access: "write" },
      ],
    })).toThrow("Duplicate operation resource")
  })

  it("keeps reviewed raw access out of ordinary operation definitions", () => {
    expectTypeOf<BaseOperationDefinition<unknown, unknown>["dataAccess"]>().not.toEqualTypeOf<InfrastructureRawDataAccessCapability>()
    expect(() => defineInfrastructureRawDataAccess({
      kind: "infrastructure-raw",
      datasourceKey: "primary",
      justification: "",
      reviewKey: "SEC-42",
    })).toThrow("justification")
  })
})

describe("raw data access grant", () => {
  const spec = { kind: "infrastructure-raw", datasourceKey: "a", justification: "migration", reviewKey: "REV-1" } as const

  it("opens its own datasource and is frozen", () => {
    const grant = issueRawDataAccessGrant(spec)
    expect(Object.isFrozen(grant)).toBe(true)
    expect(openRawDataAccess(grant, "a")).toEqual(spec)
  })

  it("refuses another datasource", () => {
    const grant = issueRawDataAccessGrant(spec)
    expect(() => openRawDataAccess(grant, "b")).toThrow(new ForbiddenError("Raw data access grant is bound to a different datasource."))
  })

  it("validates the capability when issuing", () => {
    expect(() => issueRawDataAccessGrant({ ...spec, reviewKey: "" })).toThrow(ConfigurationError)
  })

  it("is not reachable from an operation context", () => {
    const context = createOperationContext({ persistence: {} as never, runtimeCapabilities: {} as never })
    const seen: string[] = []
    for (let o: object | null = context; o; o = Object.getPrototypeOf(o)) seen.push(...Reflect.ownKeys(o).map(String))
    expect(seen.filter((k) => /raw|grant|issue/i.test(k))).toEqual([])
    const values = Object.values(context).filter((v) => typeof v === "function")
    expect(values).not.toContain(issueRawDataAccessGrant)
  })

  it.each<[string, () => unknown]>([
    ["plain object of the same shape", () => ({ ...spec })],
    ["frozen plain object", () => Object.freeze({ ...spec })],
    ["spread copy", () => ({ ...issueRawDataAccessGrant(spec) })],
    ["JSON round-trip", () => JSON.parse(JSON.stringify(issueRawDataAccessGrant(spec)))],
    ["Object.create(grant)", () => Object.create(issueRawDataAccessGrant(spec))],
    ["structural capability from the deprecated factory", () => defineInfrastructureRawDataAccess({ ...spec })],
    ["null", () => null],
    ["string", () => "grant"],
  ])("rejects %s", (_name, make) => {
    expect(() => openRawDataAccess(make() as RawDataAccessGrant, "a")).toThrow(new ForbiddenError("Raw data access requires a core-issued grant."))
  })
})
