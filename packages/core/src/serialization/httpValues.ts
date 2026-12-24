import type { JsonSchema } from "./jsonSchemaSubset"

/**
 * How a value written as text (a query parameter, a response header) and a media type are read, once, for the typed client,
 * the handlers and the OpenAPI behaviour check.
 */

const jsonNumber = (): RegExp => /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/

/**
 * The value a scalar schema reads from `text`: a number for `integer` and `number`, a boolean for `boolean`, else the text.
 * Text that is not such a value is returned as it is, so that validating it against the schema refuses it.
 */
export function scalarFromText(schema: JsonSchema, text: string): unknown {
  const { type } = schema as { readonly type?: unknown }
  if ((type === "integer" || type === "number") && jsonNumber().test(text)) {
    const number = Number(text)
    return Number.isFinite(number) ? number : text
  }
  if (type === "boolean" && (text === "true" || text === "false")) return text === "true"
  return text
}

/** Whether a `Content-Type` value is one of the declared media types. Parameters are ignored; `*\/*` takes anything, also none. */
export function mediaTypeAllowed(declared: readonly string[], contentType: string | null | undefined): boolean {
  if (declared.includes("*/*")) return true
  const mediaType = (contentType ?? "").split(";", 1)[0]!.trim().toLowerCase()
  return declared.includes(mediaType)
}
