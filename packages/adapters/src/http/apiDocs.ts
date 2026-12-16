import { ConfigurationError, UnauthorizedError } from "@xonava/core/domain"
import type { OpenApiDocument, OpenApiJson } from "../openapi/types"
import { createFrameworkErrorHandler, frameworkJson, type FrameworkErrorHandlerOptions } from "./handleFrameworkCoreError"
import type { HttpHandler } from "./frameworkAdapter"

/**
 * Who may read the served API documentation. There is no default: the application states one of the two, so documentation
 * is never public by omission.
 *
 * - `{ authenticate }`: the same check the API applies. It receives the request and must return exactly `true` to admit it;
 *   `false` (or anything else) answers 401, and a thrown framework error is answered as the API answers it.
 * - `{ public: true }`: anyone may read the documentation.
 */
export type ApiDocsAccess =
  | { readonly public: true }
  | { readonly authenticate: (request: Request) => boolean | Promise<boolean> }

export interface ApiDocsOptions extends FrameworkErrorHandlerOptions {
  /** The document from `generateOpenApiDocument`. It is copied when the handlers are created, so later changes to the object are not served. */
  readonly document: OpenApiDocument
  readonly access: ApiDocsAccess
}

export interface ApiDocsHandlers {
  /** `GET <mount>/openapi.json`: the document. */
  readonly json: HttpHandler
  /** `GET <mount>/`: a self-contained HTML page rendered from the document. */
  readonly page: HttpHandler
}

/** Route paths relative to the mount point, for adapters that bind routes one by one. */
export const API_DOCS_JSON_PATH = "/openapi.json"
export const API_DOCS_PAGE_PATH = "/"

/** The page loads nothing (no script, no font, no image, no frame) and is not framed; the one inline stylesheet is allowed explicitly. */
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const JSON_CSP = "default-src 'none'; frame-ancestors 'none'"

function safeHeaders(contentType: string, csp: string): Headers {
  return new Headers({
    "content-type": contentType,
    "content-security-policy": csp,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "cross-origin-resource-policy": "same-origin",
  })
}

const HTML_ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }
const escapeHtml = (value: unknown): string => String(value).replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]!)

type JsonObject = { readonly [key: string]: OpenApiJson }
const isObject = (value: OpenApiJson | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value)
const asObject = (value: OpenApiJson | undefined): JsonObject => (isObject(value) ? value : {})
const asArray = (value: OpenApiJson | undefined): readonly OpenApiJson[] => (Array.isArray(value) ? value : [])
const text = (value: OpenApiJson | undefined): string => (typeof value === "string" ? value : "")
const pretty = (value: OpenApiJson | undefined): string => `<pre>${escapeHtml(JSON.stringify(value ?? null, null, 2))}</pre>`
const anchor = (name: string): string => `schema-${name.replace(/[^A-Za-z0-9_-]/g, "_")}`
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"]

const STYLE = `body{font:15px/1.5 system-ui,sans-serif;margin:0 auto;max-width:60rem;padding:1rem 1.25rem;color:#1b1f24;background:#fff}
code,pre{font-family:ui-monospace,monospace;font-size:13px}pre{background:#f4f5f7;padding:.6rem .8rem;overflow:auto;border-radius:4px}
details{border:1px solid #d0d4da;border-radius:6px;margin:.5rem 0;padding:.4rem .8rem}summary{cursor:pointer}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #e3e5e8;padding:.25rem .5rem;text-align:left}
.method{font-weight:600;text-transform:uppercase;display:inline-block;min-width:4.5rem}.muted{color:#5b636d}.desc{white-space:pre-wrap}
@media (prefers-color-scheme:dark){body{background:#14171a;color:#e6e8eb}pre{background:#1e2227}details{border-color:#343a41}td,th{border-bottom-color:#2a2f35}.muted{color:#9aa3ad}}`

/** The type a parameter's schema states (`string`, `integer|null`), or the reference it points at. */
function typeLabel(schema: JsonObject): string {
  const type = schema.type
  if (Array.isArray(type)) return type.join("|")
  return typeof type === "string" ? type : text(schema.$ref)
}

function renderParameters(parameters: readonly OpenApiJson[]): string {
  if (parameters.length === 0) return ""
  const rows = parameters.map((entry) => {
    const parameter = asObject(entry)
    const name = text(parameter.name) || text(parameter.$ref)
    return `<tr><td><code>${escapeHtml(name)}</code></td><td>${escapeHtml(text(parameter.in))}</td><td>${parameter.required === true ? "required" : "optional"}</td><td><code>${escapeHtml(typeLabel(asObject(parameter.schema)))}</code></td></tr>`
  })
  return `<h4>Parameters</h4><table><tr><th>Name</th><th>In</th><th>Required</th><th>Type</th></tr>${rows.join("")}</table>`
}

function renderContent(content: JsonObject): string {
  return Object.keys(content).map((media) => `<p><code>${escapeHtml(media)}</code></p>${pretty(asObject(content[media]).schema)}`).join("")
}

function renderOperation(path: string, method: string, operation: JsonObject): string {
  const summary = text(operation.summary) || text(operation.operationId)
  const security = asArray(operation.security)
  const body = asObject(operation.requestBody)
  const responses = asObject(operation.responses)
  return `<details><summary><span class="method">${escapeHtml(method)}</span> <code>${escapeHtml(path)}</code> <span class="muted">${escapeHtml(summary)}</span>${operation.deprecated === true ? " <strong>deprecated</strong>" : ""}</summary>`
    + (text(operation.operationId) ? `<p class="muted">Operation <code>${escapeHtml(text(operation.operationId))}</code></p>` : "")
    + (text(operation.description) ? `<p class="desc">${escapeHtml(text(operation.description))}</p>` : "")
    + (security.length > 0 ? `<p>Requires: <code>${escapeHtml(JSON.stringify(security))}</code></p>` : "")
    + renderParameters(asArray(operation.parameters))
    + (isObject(operation.requestBody) ? `<h4>Request body${body.required === true ? " (required)" : ""}</h4>${renderContent(asObject(body.content))}` : "")
    + `<h4>Responses</h4>`
    + Object.keys(responses).map((status) => {
      const response = asObject(responses[status])
      const described = text(response.description) || (typeof response.$ref === "string" ? response.$ref : "")
      return `<p><strong>${escapeHtml(status)}</strong> ${escapeHtml(described)}</p>${renderContent(asObject(response.content))}`
    }).join("")
    + `</details>`
}

/** The page body, which does not depend on the request. Everything from the document is HTML-escaped; no script is emitted. */
function renderPageBody(document: OpenApiDocument): string {
  const info = asObject(document.info)
  const servers = asArray(document.servers as OpenApiJson | undefined).map((server) => asObject(server))
  const schemes = asObject(document.components?.securitySchemes as OpenApiJson | undefined)
  const schemas = asObject(document.components?.schemas as OpenApiJson | undefined)
  const operations = Object.keys(document.paths).flatMap((path) => {
    const item = asObject(document.paths[path] as OpenApiJson)
    return METHODS.filter((method) => isObject(item[method])).map((method) => renderOperation(path, method, asObject(item[method])))
  })
  return `<h1>${escapeHtml(text(info.title) || "API")} <span class="muted">${escapeHtml(text(info.version))}</span></h1>`
    + (text(info.description) ? `<p class="desc">${escapeHtml(text(info.description))}</p>` : "")
    + (servers.length > 0 ? `<h2>Servers</h2><ul>${servers.map((server) => `<li><code>${escapeHtml(text(server.url))}</code> ${escapeHtml(text(server.description))}</li>`).join("")}</ul>` : "")
    + (Object.keys(schemes).length > 0 ? `<h2>Authentication</h2>${Object.keys(schemes).map((name) => `<p><code>${escapeHtml(name)}</code></p>${pretty(schemes[name])}`).join("")}` : "")
    + `<h2>Operations</h2>${operations.join("")}`
    + (Object.keys(schemas).length > 0 ? `<h2>Schemas</h2>${Object.keys(schemas).map((name) => `<details id="${escapeHtml(anchor(name))}"><summary><code>${escapeHtml(name)}</code></summary>${pretty(schemas[name])}</details>`).join("")}` : "")
}

function validate(options: ApiDocsOptions): void {
  const { document, access } = options as { document?: unknown; access?: unknown }
  if (!isObject(document as OpenApiJson) || typeof (document as { openapi?: unknown }).openapi !== "string" || !isObject((document as { paths?: OpenApiJson }).paths)) {
    throw new ConfigurationError("API docs require an OpenAPI document with an openapi version and paths")
  }
  if (typeof access !== "object" || access === null) throw new ConfigurationError("API docs require an explicit access: { authenticate } or { public: true }")
  const { public: isPublic, authenticate } = access as { public?: unknown; authenticate?: unknown }
  const hasAuthenticate = authenticate !== undefined
  if (isPublic !== undefined && isPublic !== true) throw new ConfigurationError("API docs access.public must be true when given")
  if (hasAuthenticate && typeof authenticate !== "function") throw new ConfigurationError("API docs access.authenticate must be a function")
  if ((isPublic === true) === hasAuthenticate) throw new ConfigurationError("API docs access must be exactly one of { authenticate } or { public: true }")
}

/**
 * The one implementation every adapter mounts. The docs are off unless the application calls this (or an adapter's wrapper of it),
 * and a call without an explicit `access` throws. Both responses carry `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`
 * and a Content-Security-Policy that forbids scripts and every external load.
 */
export function createApiDocsHandlers(options: ApiDocsOptions): ApiDocsHandlers {
  validate(options)
  // Read once: later edits to the caller's access object cannot turn an authenticated docs route public or swap the check.
  const authenticate = "authenticate" in options.access ? options.access.authenticate : undefined
  // A snapshot, so the served bytes are fixed when the handlers are created and a later mutation of the object cannot change them.
  const snapshot = JSON.parse(JSON.stringify(options.document)) as OpenApiDocument
  const json = JSON.stringify(snapshot)
  const body = renderPageBody(snapshot)
  const title = escapeHtml(text(asObject(snapshot.info as OpenApiJson).title) || "API")
  const fail = createFrameworkErrorHandler(options)

  const guarded = (respond: (request: Request) => Response): HttpHandler => async (request) => {
    try {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return frameworkJson({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" }, { status: 405, headers: { Allow: "GET, HEAD" } })
      }
      if (authenticate && (await authenticate(request)) !== true) throw new UnauthorizedError()
      const response = respond(request)
      return request.method === "HEAD" ? new Response(null, { status: response.status, headers: response.headers }) : response
    } catch (error) {
      return fail(error)
    }
  }

  return {
    json: guarded(() => new Response(json, { status: 200, headers: safeHeaders("application/json; charset=utf-8", JSON_CSP) })),
    page: guarded((request) => {
      const base = new URL(request.url).pathname.replace(/\/+$/, "")
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${title}</title><style>${STYLE}</style></head><body><p><a href="${escapeHtml(`${base}${API_DOCS_JSON_PATH}`)}">openapi.json</a></p>${body}</body></html>`
      return new Response(html, { status: 200, headers: safeHeaders("text/html; charset=utf-8", PAGE_CSP) })
    }),
  }
}
