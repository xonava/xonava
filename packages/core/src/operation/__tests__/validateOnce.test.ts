import { describe, expect, it } from "vitest"
import { ConfigurationError, ValidationError } from "../../domain"
import { createOperation } from "../createOperation"
import { validateOperationDefinition } from "../validateOperationDefinition"
import type { OperationDefinition } from "../operationDefinition"

const allow = { authorize: async () => ({ allowed: true }) }
const read = (extra: Record<string, unknown> = {}): OperationDefinition<unknown, unknown> => ({ key: "reader", kind: "read", exposure: "protected", authorization: allow, execute: async () => ({}), ...extra }) as never

describe("an operation definition is validated once", () => {
  it("returns a validated definition unchanged, and createOperation's runs reuse it", () => {
    const validated = validateOperationDefinition(read())
    expect(validateOperationDefinition(validated)).toBe(validated)
    expect(Object.isFrozen(validated)).toBe(true)
    expect(createOperation(read()).definition).not.toBe(validated)
    const operation = createOperation(read())
    expect(validateOperationDefinition(operation.definition as never)).toBe(operation.definition)
  })

  it("validates every other object in full: a copy, a spread, a thawed clone", () => {
    const validated = validateOperationDefinition(read())
    const copies = [{ ...validated }, { ...read() }, Object.create(validated) as typeof validated]
    for (const copy of copies) {
      const result = validateOperationDefinition(copy)
      expect(result).not.toBe(validated)
      expect(result.key).toBe("reader")
    }
    // The copy is checked, not trusted: tampering with a spread of a validated definition is refused.
    expect(() => validateOperationDefinition({ ...validated, exposure: "nonsense" } as never)).toThrow(ConfigurationError)
    expect(() => validateOperationDefinition({ ...validated, key: " " } as never)).toThrow(ValidationError)
    expect(() => validateOperationDefinition({ ...validated, execute: undefined } as never)).toThrow()
  })

  it("refuses an invalid definition every time, and never remembers it", () => {
    const invalid = read({ exposure: "nonsense" })
    for (let attempt = 0; attempt < 3; attempt++) expect(() => validateOperationDefinition(invalid)).toThrow(ConfigurationError)
    expect(() => validateOperationDefinition(null as never)).toThrow(ValidationError)
    expect(() => validateOperationDefinition(undefined as never)).toThrow(ValidationError)
  })

  it("cannot be altered once validated, so the verdict cannot go stale", () => {
    const validated = validateOperationDefinition(read()) as { exposure: string }
    expect(() => { validated.exposure = "public" }).toThrow()
    expect(validateOperationDefinition(validated as never)).toBe(validated)
  })
})
