import type { OpenApiDocument, OpenApiJson } from "./types"

/** `breaking`: a client written against the base document can fail against the next one. `additive`: it cannot. */
export type OpenApiChangeKind = "breaking" | "additive"

export interface OpenApiChange {
  readonly kind: OpenApiChangeKind
  /** A stable, machine-readable name for the rule that classified the change. */
  readonly code: string
  /** Where the change is, as a `.`-joined path from the document root (`paths./orders.post.requestBody...`). */
  readonly location: string
  readonly message: string
}

export interface OpenApiDiff {
  /** Every change, ordered by location, then code, then kind and message, so the same two documents always give the same list. */
  readonly changes: readonly OpenApiChange[]
  readonly breaking: readonly OpenApiChange[]
  readonly additive: readonly OpenApiChange[]
}

type Json = OpenApiJson | undefined
type JsonObject = { readonly [key: string]: OpenApiJson }
/** `input`: the server reads the value (a request). `output`: the server writes it (a response). The same edit is safe in one and breaking in the other. */
type Direction = "input" | "output"

const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"])

const isObject = (value: Json): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value)
const asObject = (value: Json): JsonObject => (isObject(value) ? value : {})
const asArray = (value: Json): readonly OpenApiJson[] => (Array.isArray(value) ? value : [])

/** Canonical JSON: object keys sorted, so equal values compare equal whatever order the generator wrote them in. */
function canonical(value: Json): string {
  if (value === undefined) return "undefined"
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`
  return JSON.stringify(value)
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

class Collector {
  readonly changes: OpenApiChange[] = []
  private readonly seen = new Set<string>()
  add(kind: OpenApiChangeKind, code: string, location: string, message: string): void {
    const key = `${kind}\u0000${code}\u0000${location}\u0000${message}`
    if (this.seen.has(key)) return
    this.seen.add(key)
    this.changes.push({ kind, code, location, message })
  }
}

function resolveRef(document: OpenApiDocument, value: Json): Json {
  let current = value
  for (let hops = 0; hops < 32 && isObject(current) && typeof current.$ref === "string"; hops++) {
    const ref: string = current.$ref
    if (!ref.startsWith("#/")) return current
    let target: Json = document as unknown as OpenApiJson
    for (const raw of ref.slice(2).split("/")) {
      const segment = raw.replace(/~1/g, "/").replace(/~0/g, "~")
      target = isObject(target) ? target[segment] : undefined
    }
    if (target === undefined) return current
    current = target
  }
  return current
}

function typeSet(schema: JsonObject): ReadonlySet<string> | undefined {
  const type = schema.type
  if (typeof type === "string") return new Set([type])
  if (Array.isArray(type)) return new Set(type.filter((entry): entry is string => typeof entry === "string"))
  return undefined
}

/** Whether every value of type `inner` is a value of type `outer` (`integer` is a kind of `number`). */
function typeWithin(inner: string, outer: ReadonlySet<string>): boolean {
  return outer.has(inner) || (inner === "integer" && outer.has("number"))
}

/** Bounds whose tightening narrows what a request may carry, and whose loosening narrows what a response promises. */
const LOWER_BOUNDS = ["minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties"] as const
const UPPER_BOUNDS = ["maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties"] as const
/** Keywords that only describe: a change to them never changes what is valid. */
const ANNOTATIONS = new Set(["description", "title", "example", "examples", "default", "deprecated", "readOnly", "writeOnly", "externalDocs", "$comment", "xml"])
/** Keywords this comparison understands; any other keyword that differs is reported as breaking, because it cannot be proven safe. */
const UNDERSTOOD = new Set(["type", "enum", "format", "properties", "required", "items", "additionalProperties", "oneOf", "anyOf", "allOf", "$ref", "pattern", "discriminator", ...LOWER_BOUNDS, ...UPPER_BOUNDS])

class Differ {
  private readonly out = new Collector()
  private readonly active = new Set<string>()

  constructor(private readonly base: OpenApiDocument, private readonly next: OpenApiDocument) {}

  run(): OpenApiDiff {
    this.servers()
    this.paths()
    const changes = [...this.out.changes].sort((a, b) =>
      compareStrings(a.location, b.location) || compareStrings(a.code, b.code) || compareStrings(a.kind, b.kind) || compareStrings(a.message, b.message))
    return { changes, breaking: changes.filter((change) => change.kind === "breaking"), additive: changes.filter((change) => change.kind === "additive") }
  }

  private servers(): void {
    const urls = (document: OpenApiDocument): Set<string> => new Set(asArray(document.servers as Json).map((server) => asObject(server).url).filter((url): url is string => typeof url === "string"))
    const before = urls(this.base)
    const after = urls(this.next)
    for (const url of before) if (!after.has(url)) this.out.add("breaking", "server-removed", "servers", `Server ${url} was removed.`)
    for (const url of after) if (!before.has(url)) this.out.add("additive", "server-added", "servers", `Server ${url} was added.`)
  }

  private paths(): void {
    const before = this.base.paths
    const after = this.next.paths
    for (const path of Object.keys(before)) {
      if (!(path in after)) { this.out.add("breaking", "path-removed", `paths.${path}`, `Path ${path} was removed.`); continue }
      this.pathItem(path, asObject(before[path]), asObject(after[path]))
    }
    for (const path of Object.keys(after)) {
      if (!(path in before)) this.out.add("additive", "path-added", `paths.${path}`, `Path ${path} was added.`)
    }
  }

  private pathItem(path: string, before: JsonObject, after: JsonObject): void {
    const methods = (item: JsonObject) => Object.keys(item).filter((key) => METHODS.has(key))
    for (const method of methods(before)) {
      const location = `paths.${path}.${method}`
      if (!isObject(after[method])) { this.out.add("breaking", "operation-removed", location, `Operation ${method.toUpperCase()} ${path} was removed.`); continue }
      this.operation(location, path, method, before, after)
    }
    for (const method of methods(after)) {
      if (!isObject(before[method])) this.out.add("additive", "operation-added", `paths.${path}.${method}`, `Operation ${method.toUpperCase()} ${path} was added.`)
    }
  }

  private operation(location: string, path: string, method: string, beforeItem: JsonObject, afterItem: JsonObject): void {
    const before = asObject(beforeItem[method])
    const after = asObject(afterItem[method])
    this.security(location, asArray(before.security ?? (this.base as unknown as JsonObject).security), asArray(after.security ?? (this.next as unknown as JsonObject).security))
    if (after.deprecated === true && before.deprecated !== true) this.out.add("additive", "operation-deprecated", location, `Operation ${method.toUpperCase()} ${path} was deprecated.`)
    this.parameters(location, this.parameterMap(this.base, beforeItem, before), this.parameterMap(this.next, afterItem, after))
    this.requestBody(`${location}.requestBody`, this.base, before.requestBody, this.next, after.requestBody)
    this.responses(`${location}.responses`, asObject(before.responses), asObject(after.responses))
  }

  private security(location: string, before: readonly OpenApiJson[], after: readonly OpenApiJson[]): void {
    if (before.length === 0 && after.length > 0) { this.out.add("breaking", "security-added", `${location}.security`, "The operation now requires authentication."); return }
    if (before.length > 0 && after.length === 0) { this.out.add("additive", "security-removed", `${location}.security`, "The operation no longer requires authentication."); return }
    const was = new Set(before.map(canonical))
    const now = new Set(after.map(canonical))
    for (const requirement of was) if (!now.has(requirement)) this.out.add("breaking", "security-alternative-removed", `${location}.security`, `Security requirement ${requirement} is no longer accepted.`)
    for (const requirement of now) if (!was.has(requirement)) this.out.add("additive", "security-alternative-added", `${location}.security`, `Security requirement ${requirement} is now accepted.`)
  }

  private parameterMap(document: OpenApiDocument, item: JsonObject, operation: JsonObject): Map<string, JsonObject> {
    const result = new Map<string, JsonObject>()
    for (const entry of [...asArray(item.parameters), ...asArray(operation.parameters)]) {
      const parameter = asObject(resolveRef(document, entry))
      if (typeof parameter.in === "string" && typeof parameter.name === "string") result.set(`${parameter.in}:${parameter.name}`, parameter)
    }
    return result
  }

  private parameters(location: string, before: Map<string, JsonObject>, after: Map<string, JsonObject>): void {
    for (const key of before.keys()) {
      const where = `${location}.parameters.${key}`
      const was = before.get(key)!
      const now = after.get(key)
      if (!now) { this.out.add("breaking", "parameter-removed", where, `Parameter ${key} was removed.`); continue }
      if (was.required !== true && now.required === true) this.out.add("breaking", "parameter-made-required", where, `Parameter ${key} became required.`)
      else if (was.required === true && now.required !== true) this.out.add("additive", "parameter-made-optional", where, `Parameter ${key} became optional.`)
      this.parameterSchema(where, was, now)
    }
    for (const key of after.keys()) {
      if (before.has(key)) continue
      const required = after.get(key)!.required === true
      this.out.add(required ? "breaking" : "additive", required ? "required-parameter-added" : "optional-parameter-added", `${location}.parameters.${key}`, `${required ? "Required" : "Optional"} parameter ${key} was added.`)
    }
  }

  /** A scalar query parameter may become an array that takes one value: a single value is an array of one. The reverse breaks callers. */
  private parameterSchema(location: string, before: JsonObject, after: JsonObject): void {
    const was = asObject(resolveRef(this.base, before.schema))
    const now = asObject(resolveRef(this.next, after.schema))
    const wasArray = was.type === "array"
    const nowArray = now.type === "array"
    if (before.in === "query" && wasArray !== nowArray) {
      if (nowArray && !(typeof now.minItems === "number" && now.minItems > 1)) {
        this.out.add("additive", "parameter-made-array", location, "The parameter now takes several values; one value is still accepted.")
        this.schema(`${location}.schema.items`, "input", before.schema, now.items)
      } else {
        this.out.add("breaking", nowArray ? "parameter-made-array" : "parameter-made-scalar", location, nowArray ? "The parameter now needs several values." : "The parameter no longer takes several values.")
      }
      return
    }
    for (const keyword of ["style", "explode"] as const) {
      if (canonical(before[keyword]) !== canonical(after[keyword])) this.out.add("breaking", "parameter-serialization-changed", `${location}.${keyword}`, `${keyword} changed, so values are read differently.`)
    }
    this.schema(`${location}.schema`, "input", before.schema, after.schema)
  }

  private requestBody(location: string, baseDocument: OpenApiDocument, beforeRaw: Json, nextDocument: OpenApiDocument, afterRaw: Json): void {
    const before = resolveRef(baseDocument, beforeRaw)
    const after = resolveRef(nextDocument, afterRaw)
    if (!isObject(before) && !isObject(after)) return
    if (isObject(before) && !isObject(after)) { this.out.add("breaking", "request-body-removed", location, "The request body was removed."); return }
    if (!isObject(before) && isObject(after)) {
      const required = after.required === true
      this.out.add(required ? "breaking" : "additive", required ? "required-request-body-added" : "optional-request-body-added", location, `${required ? "A required" : "An optional"} request body was added.`)
      return
    }
    const was = before as JsonObject
    const now = after as JsonObject
    if (was.required !== true && now.required === true) this.out.add("breaking", "request-body-made-required", location, "The request body became required.")
    else if (was.required === true && now.required !== true) this.out.add("additive", "request-body-made-optional", location, "The request body became optional.")
    const wasLength = was["x-xonava-length-required"] === true
    const nowLength = now["x-xonava-length-required"] === true
    if (wasLength !== nowLength) this.out.add(nowLength ? "breaking" : "additive", nowLength ? "request-length-required" : "request-length-optional", location, nowLength ? "The request must now declare its Content-Length." : "The request no longer needs a Content-Length.")
    this.content(location, "input", asObject(was.content), asObject(now.content))
  }

  /**
   * A request that stops taking a media type breaks the callers who send it. A response breaks its readers both when it stops
   * sending one and when it may newly send one, also where it had no body before.
   */
  private content(location: string, direction: Direction, before: JsonObject, after: JsonObject): void {
    const side = direction === "input" ? "request" : "response"
    for (const media of Object.keys(before)) {
      const where = `${location}.${media}`
      if (!(media in after)) {
        // A request body that now takes anything still takes this one.
        if (!(direction === "input" && "*/*" in after)) this.out.add("breaking", `${side}-media-type-removed`, where, `Media type ${media} was removed.`)
        continue
      }
      const was = asObject(before[media])
      const now = asObject(after[media])
      if (was["x-xonava-content"] !== now["x-xonava-content"]) this.out.add("breaking", `${side}-content-kind-changed`, where, `The body of ${media} changed between JSON, text and binary.`)
      this.maxBytes(where, direction, was["x-xonava-max-bytes"], now["x-xonava-max-bytes"])
      this.schema(`${where}.schema`, direction, was.schema, now.schema)
    }
    for (const media of Object.keys(after)) {
      if (!(media in before)) this.out.add(direction === "input" ? "additive" : "breaking", `${side}-media-type-added`, `${location}.${media}`, `Media type ${media} was added.`)
    }
  }

  private maxBytes(location: string, direction: Direction, before: Json, after: Json): void {
    if (typeof before !== "number" || typeof after !== "number" || before === after) return
    const lowered = after < before
    this.out.add((direction === "input") === lowered ? "breaking" : "additive", lowered ? "max-bytes-lowered" : "max-bytes-raised", `${location}.x-xonava-max-bytes`, `The size limit changed from ${String(before)} to ${String(after)} bytes.`)
  }

  private responses(location: string, before: JsonObject, after: JsonObject): void {
    for (const status of Object.keys(before)) {
      const where = `${location}.${status}`
      if (!(status in after)) { this.out.add("breaking", "response-removed", where, `Response ${status} was removed.`); continue }
      const was = asObject(resolveRef(this.base, before[status]))
      const now = asObject(resolveRef(this.next, after[status]))
      this.content(`${where}.content`, "output", asObject(was.content), asObject(now.content))
      this.headers(`${where}.headers`, asObject(was.headers), asObject(now.headers))
    }
    for (const status of Object.keys(after)) {
      if (!(status in before)) this.out.add("additive", "response-added", `${location}.${status}`, `Response ${status} was added.`)
    }
  }

  private headers(location: string, before: JsonObject, after: JsonObject): void {
    for (const name of Object.keys(before)) {
      const where = `${location}.${name}`
      if (!(name in after)) { this.out.add("breaking", "response-header-removed", where, `Response header ${name} was removed.`); continue }
      const was = asObject(resolveRef(this.base, before[name]))
      const now = asObject(resolveRef(this.next, after[name]))
      if (was.required === true && now.required !== true) this.out.add("breaking", "response-header-made-optional", where, `Response header ${name} is no longer always sent.`)
      this.schema(`${where}.schema`, "output", was.schema, now.schema)
    }
    for (const name of Object.keys(after)) {
      if (!(name in before)) this.out.add("additive", "response-header-added", `${location}.${name}`, `Response header ${name} was added.`)
    }
  }

  private schema(location: string, direction: Direction, beforeRaw: Json, afterRaw: Json): void {
    if (beforeRaw === undefined && afterRaw === undefined) return
    if (beforeRaw === undefined || afterRaw === undefined) {
      // A request schema that appears narrows what was free; a response schema that disappears withdraws a promise.
      const narrowed = (afterRaw !== undefined) === (direction === "input")
      this.out.add(narrowed ? "breaking" : "additive", afterRaw !== undefined ? "schema-added" : "schema-removed", location, `The schema was ${afterRaw !== undefined ? "added" : "removed"}.`)
      return
    }
    if (typeof beforeRaw === "object" && typeof afterRaw === "object" && canonical(beforeRaw) === canonical(afterRaw) && !this.mentionsRef(beforeRaw)) return
    const guard = `${direction}|${canonical(beforeRaw)}|${canonical(afterRaw)}`
    if (this.active.has(guard)) return
    this.active.add(guard)
    try {
      const before = asObject(resolveRef(this.base, beforeRaw))
      const after = asObject(resolveRef(this.next, afterRaw))
      this.schemaObjects(location, direction, before, after)
    } finally {
      this.active.delete(guard)
    }
  }

  /** Whether the value points at a component that may itself have changed, so equal text is not proof of equal meaning. */
  private mentionsRef(value: Json): boolean {
    if (Array.isArray(value)) return value.some((entry) => this.mentionsRef(entry))
    if (!isObject(value)) return false
    return typeof value.$ref === "string" || Object.values(value).some((entry) => this.mentionsRef(entry))
  }

  private schemaObjects(location: string, direction: Direction, before: JsonObject, after: JsonObject): void {
    this.types(location, direction, before, after)
    this.enums(location, direction, before, after)
    this.formatAndPattern(location, direction, before, after)
    this.bounds(location, direction, before, after)
    this.objectShape(location, direction, before, after)
    if (before.items !== undefined || after.items !== undefined) this.schema(`${location}.items`, direction, before.items, after.items)
    this.composition(location, direction, before, after)
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (UNDERSTOOD.has(key) || ANNOTATIONS.has(key) || key.startsWith("x-")) continue
      if (canonical(before[key]) !== canonical(after[key])) this.out.add("breaking", "schema-keyword-changed", `${location}.${key}`, `Schema keyword ${key} changed in a way this check cannot prove compatible.`)
    }
  }

  private types(location: string, direction: Direction, before: JsonObject, after: JsonObject): void {
    const was = typeSet(before)
    const now = typeSet(after)
    if (!was && !now) return
    if (!was || !now) {
      const narrowed = now !== undefined === (direction === "input")
      this.out.add(narrowed ? "breaking" : "additive", "type-constraint-changed", `${location}.type`, now ? "A type constraint was added." : "The type constraint was removed.")
      return
    }
    // For a request the server must accept every old type; for a response a client must still handle every new type.
    const [inner, outer] = direction === "input" ? [was, now] : [now, was]
    const escaped = [...inner].some((type) => !typeWithin(type, outer))
    const wasLabel = [...was].sort().join("|")
    const nowLabel = [...now].sort().join("|")
    const message = `Type changed from ${wasLabel} to ${nowLabel}.`
    if (escaped) this.out.add("breaking", direction === "input" ? "type-narrowed" : "type-widened", `${location}.type`, message)
    else if (wasLabel !== nowLabel) this.out.add("additive", direction === "input" ? "type-widened" : "type-narrowed", `${location}.type`, message)
  }

  private enums(location: string, direction: Direction, before: JsonObject, after: JsonObject): void {
    const was = Array.isArray(before.enum) ? new Set(before.enum.map(canonical)) : undefined
    const now = Array.isArray(after.enum) ? new Set(after.enum.map(canonical)) : undefined
    const where = `${location}.enum`
    if (!was && !now) return
    if (!was || !now) {
      const narrowed = now !== undefined === (direction === "input")
      this.out.add(narrowed ? "breaking" : "additive", now ? "enum-added" : "enum-removed", where, now ? "An enum constraint was added." : "The enum constraint was removed.")
      return
    }
    // Input: a value the server stopped accepting breaks callers. Output: a value the server may newly send breaks exhaustive clients.
    const gone = [...was].filter((value) => !now.has(value))
    const fresh = [...now].filter((value) => !was.has(value))
    for (const value of gone) this.out.add(direction === "input" ? "breaking" : "additive", "enum-value-removed", where, `Enum value ${value} was removed.`)
    for (const value of fresh) this.out.add(direction === "input" ? "additive" : "breaking", "enum-value-added", where, `Enum value ${value} was added.`)
  }

  private formatAndPattern(location: string, direction: Direction, before: JsonObject, after: JsonObject): void {
    for (const keyword of ["format", "pattern"] as const) {
      const was = before[keyword]
      const now = after[keyword]
      if (canonical(was) === canonical(now)) continue
      const where = `${location}.${keyword}`
      if (was !== undefined && now !== undefined) this.out.add("breaking", `${keyword}-changed`, where, `${keyword} changed from ${canonical(was)} to ${canonical(now)}.`)
      else if (now !== undefined) this.out.add(direction === "input" ? "breaking" : "additive", `${keyword}-added`, where, `${keyword} ${canonical(now)} was added.`)
      else this.out.add(direction === "input" ? "additive" : "breaking", `${keyword}-removed`, where, `${keyword} ${canonical(was)} was removed.`)
    }
  }

  private bounds(location: string, direction: Direction, before: JsonObject, after: JsonObject): void {
    const check = (keyword: string, tighter: (was: number, now: number) => boolean) => {
      const was = typeof before[keyword] === "number" ? before[keyword] : undefined
      const now = typeof after[keyword] === "number" ? after[keyword] : undefined
      if (was === now) return
      const where = `${location}.${keyword}`
      const tightened = was === undefined || (now !== undefined && tighter(was, now))
      const message = `${keyword} changed from ${was ?? "unbounded"} to ${now ?? "unbounded"}.`
      // Tightening narrows what a request may carry; loosening narrows what a response promises.
      const breaking = direction === "input" ? tightened : !tightened
      this.out.add(breaking ? "breaking" : "additive", tightened ? `${keyword}-tightened` : `${keyword}-loosened`, where, message)
    }
    for (const keyword of LOWER_BOUNDS) check(keyword, (was, now) => now > was)
    for (const keyword of UPPER_BOUNDS) check(keyword, (was, now) => now < was)
  }

  private objectShape(location: string, direction: Direction, before: JsonObject, after: JsonObject): void {
    const wasProps = asObject(before.properties)
    const nowProps = asObject(after.properties)
    const wasRequired = new Set(asArray(before.required).filter((name): name is string => typeof name === "string"))
    const nowRequired = new Set(asArray(after.required).filter((name): name is string => typeof name === "string"))
    for (const name of Object.keys(wasProps)) {
      const where = `${location}.properties.${name}`
      if (!(name in nowProps)) {
        this.out.add("breaking", "property-removed", where, `Property ${name} was removed.`)
        continue
      }
      this.schema(where, direction, wasProps[name], nowProps[name])
    }
    for (const name of Object.keys(nowProps)) {
      if (name in wasProps) continue
      const where = `${location}.properties.${name}`
      const required = nowRequired.has(name)
      if (direction === "input" && required) this.out.add("breaking", "required-property-added", where, `Required input property ${name} was added.`)
      else this.out.add("additive", direction === "input" ? "optional-property-added" : "property-added", where, `Property ${name} was added.`)
    }
    for (const name of new Set([...wasRequired, ...nowRequired])) {
      if (!(name in wasProps) || !(name in nowProps)) continue
      const where = `${location}.required.${name}`
      if (!wasRequired.has(name) && nowRequired.has(name)) {
        if (direction === "input") this.out.add("breaking", "property-made-required", where, `Input property ${name} became required.`)
        else this.out.add("additive", "property-made-required", where, `Output property ${name} is now always present.`)
      } else if (wasRequired.has(name) && !nowRequired.has(name)) {
        if (direction === "input") this.out.add("additive", "property-made-optional", where, `Input property ${name} became optional.`)
        else this.out.add("breaking", "property-made-optional", where, `Output property ${name} may now be absent.`)
      }
    }
    const was = before.additionalProperties
    const now = after.additionalProperties
    const open = (value: Json) => value === undefined || value === true
    if (canonical(was) !== canonical(now) && !(open(was) && open(now))) {
      if (typeof was === "object" && typeof now === "object") this.schema(`${location}.additionalProperties`, direction, was, now)
      else {
        // Closing an object rejects extra request fields; opening a response lets clients meet fields they did not expect.
        const closed = open(was) && !open(now)
        const opened = !open(was) && open(now)
        if (closed || opened) this.out.add((direction === "input" ? closed : opened) ? "breaking" : "additive", closed ? "additional-properties-closed" : "additional-properties-opened", `${location}.additionalProperties`, `additionalProperties changed from ${canonical(was)} to ${canonical(now)}.`)
        else this.out.add("breaking", "additional-properties-changed", `${location}.additionalProperties`, `additionalProperties changed from ${canonical(was)} to ${canonical(now)}.`)
      }
    }
  }

  /** The branches of a discriminated `oneOf` are matched by the values that name them, and compared one with the other. */
  private discriminated(location: string, direction: Direction, propertyName: string, before: readonly OpenApiJson[], after: readonly OpenApiJson[]): void {
    const values = (document: OpenApiDocument, branch: OpenApiJson): readonly string[] =>
      asArray(asObject(asObject(asObject(resolveRef(document, branch)).properties)[propertyName]).enum).filter((value): value is string => typeof value === "string")
    const was = before.map((branch) => ({ branch, values: values(this.base, branch) }))
    const now = after.map((branch) => ({ branch, values: values(this.next, branch) }))
    const shares = (left: readonly string[], right: readonly string[]) => left.some((value) => right.includes(value))
    for (const entry of was) {
      const where = `${location}.${entry.values.join("|")}`
      const matches = now.filter((other) => shares(entry.values, other.values))
      if (matches.length === 0) this.out.add(direction === "input" ? "breaking" : "additive", "oneOf-alternative-removed", where, `The alternative ${entry.values.join(", ")} was removed.`)
      for (const match of matches) this.schema(where, direction, entry.branch, match.branch)
    }
    for (const entry of now) {
      if (was.some((other) => shares(entry.values, other.values))) continue
      this.out.add(direction === "input" ? "additive" : "breaking", "oneOf-alternative-added", `${location}.${entry.values.join("|")}`, `The alternative ${entry.values.join(", ")} was added.`)
    }
  }

  private composition(location: string, direction: Direction, before: JsonObject, after: JsonObject): void {
    const wasName = asObject(before.discriminator).propertyName
    const nowName = asObject(after.discriminator).propertyName
    const discriminated = typeof wasName === "string" && wasName === nowName && Array.isArray(before.oneOf) && Array.isArray(after.oneOf)
    if (discriminated) this.discriminated(`${location}.oneOf`, direction, wasName, asArray(before.oneOf), asArray(after.oneOf))
    else if (before.oneOf !== undefined && after.oneOf !== undefined && canonical(before.discriminator) !== canonical(after.discriminator)) {
      this.out.add("breaking", "discriminator-changed", `${location}.discriminator`, "The discriminator changed.")
    }
    for (const keyword of discriminated ? ["anyOf"] as const : ["oneOf", "anyOf"] as const) {
      const was = asArray(before[keyword])
      const now = asArray(after[keyword])
      if (before[keyword] === undefined && after[keyword] === undefined) continue
      if (before[keyword] === undefined || after[keyword] === undefined) {
        this.out.add("breaking", `${keyword}-changed`, `${location}.${keyword}`, `${keyword} was ${after[keyword] === undefined ? "removed" : "added"}.`)
        continue
      }
      const wasKeys = was.map(canonical)
      const nowKeys = now.map(canonical)
      if (canonical(wasKeys) === canonical(nowKeys)) {
        was.forEach((entry, index) => this.schema(`${location}.${keyword}.${index}`, direction, entry, now[index]))
        continue
      }
      // Alternatives are matched by their text. A request may gain alternatives, a response may lose them.
      const gone = wasKeys.filter((key) => !nowKeys.includes(key))
      const fresh = nowKeys.filter((key) => !wasKeys.includes(key))
      for (const key of gone) this.out.add(direction === "input" ? "breaking" : "additive", `${keyword}-alternative-removed`, `${location}.${keyword}`, `Alternative ${key} was removed.`)
      for (const key of fresh) this.out.add(direction === "input" ? "additive" : "breaking", `${keyword}-alternative-added`, `${location}.${keyword}`, `Alternative ${key} was added.`)
    }
    const wasAll = asArray(before.allOf)
    const nowAll = asArray(after.allOf)
    // Members are compared by position; a changed member list cannot be proven compatible, so it is breaking.
    if (wasAll.map(canonical).join("|") !== nowAll.map(canonical).join("|")) this.out.add("breaking", "allOf-changed", `${location}.allOf`, "allOf changed in a way this check cannot prove compatible.")
    else wasAll.forEach((entry, index) => this.schema(`${location}.allOf.${index}`, direction, entry, nowAll[index]))
  }
}

/**
 * Compares two OpenAPI documents (as `generateOpenApiDocument` writes them) and classifies every difference a client can observe.
 *
 * A change is `breaking` when a client or server written against `base` can fail against `next`: a removed path, operation,
 * response, parameter or property, a request field made required, a narrowed type, a removed request enum value, a response enum
 * value added, security added, a tightened request constraint. It is `additive` when it cannot: an added operation, response or
 * optional field, a request enum value added, a relaxed request constraint. Direction matters, so the same edit can be one in a
 * request and the other in a response. Keywords the comparison does not understand are reported as breaking (fail closed).
 * Descriptions, titles, examples, `info` and unused components are ignored. The result is ordered, so it is deterministic.
 */
export function diffOpenApiDocuments(base: OpenApiDocument, next: OpenApiDocument): OpenApiDiff {
  return new Differ(base, next).run()
}

/** One line per change, `breaking` first, for a log or a CI failure message. */
export function formatOpenApiDiff(diff: OpenApiDiff): string {
  const line = (change: OpenApiChange) => `${change.kind === "breaking" ? "BREAKING" : "additive"} ${change.code} at ${change.location}: ${change.message}`
  return [...diff.breaking, ...diff.additive].map(line).join("\n")
}
