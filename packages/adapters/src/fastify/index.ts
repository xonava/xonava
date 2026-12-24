// @ts-nocheck
import type { FastifyPluginAsync, RouteHandlerMethod } from "fastify"
import { Readable } from "node:stream"
import type { ReadableStream } from "node:stream/web"
import { createFrameworkErrorHandler } from "../http/handleFrameworkCoreError"
import { API_DOCS_JSON_PATH, API_DOCS_PAGE_PATH, createApiDocsHandlers, type ApiDocsOptions } from "../http/apiDocs"
import { crudHttpRoutes, invokeHttpHandler, type HttpHandler, type HttpCrudHandlers } from "../http/frameworkAdapter"
import { nodeAbortSignal, nodeRequest, mustCloseConnection, nodeRequestBody, responseHeaders, validateNodeOptions, type NodeHttpAdapterOptions } from "../http/nodeAdapter"

export type FastifyAdapterOptions = NodeHttpAdapterOptions

/**
 * Fastify's router hands out a params object with its own prototype. Handlers fingerprint the raw path
 * parameters for idempotency, and canonical JSON accepts only plain objects, so copy them into one.
 */
function plainParams(params: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries((params ?? {}) as Record<string, string>))
}

/** Individual routes require a content-type parser that reads nothing, or a raw Buffer one (see fastifyCrudPlugin). */
export function createFastifyHandler(handler: HttpHandler, options: FastifyAdapterOptions): RouteHandlerMethod {
  const { origin, maxBodyBytes } = validateNodeOptions(options)
  return async (request, reply) => {
    const abort = nodeAbortSignal(request.raw, reply.raw)
    reply.raw.once('close', abort.cleanup)
    reply.raw.once('finish', abort.cleanup)
    let response: Response
    try {
      const body = nodeRequestBody(request.raw, request.body, maxBodyBytes)
      const fetchRequest = nodeRequest(request.raw, request.raw.url ?? '/', origin, body, abort.signal)
      response = await invokeHttpHandler(handler, fetchRequest, plainParams(request.params), options, request.routeOptions?.url)
    } catch (error) {
      response = createFrameworkErrorHandler(options)(error)
    }
    if (mustCloseConnection(request.raw)) reply.header('connection', 'close')
    reply.code(response.status)
    for (const [name, value] of responseHeaders(response.headers)) reply.header(name, value)
    if (request.method === 'HEAD' || !response.body) {
      await response.body?.cancel()
      return reply.send()
    }
    // Relays the bytes of the Response the framework's handler built (its status and headers, including Content-Type, are
    // copied above); nothing here renders user input into HTML.
    // nosemgrep: javascript.express.security.audit.xss.direct-response-write.direct-response-write
    return reply.send(Readable.fromWeb(response.body as ReadableStream<Uint8Array>))
  }
}

/** Register with Fastify's prefix option; parser changes remain inside this plugin. */
export const fastifyCrudPlugin: FastifyPluginAsync<FastifyAdapterOptions & { handlers: HttpCrudHandlers }> = async (app, options) => {
  const { maxBodyBytes } = validateNodeOptions(options)
  app.removeAllContentTypeParsers()
  // The parser reads nothing: the handler reads the raw stream, bounded by maxBodyBytes, once the caller is admitted.
  app.addContentTypeParser('*', (_request, _payload, done) => done(null))
  // Fastify answers a Content-Type it cannot parse (an empty value, a comma list) with its own 415 before the body
  // is read, which would skip the shared body checks and their order. The adapter rebuilds the Fetch request from the
  // raw header lines, so give Fastify's parser selection a neutral type and leave the original untouched.
  app.addHook('onRequest', async (request) => {
    if (request.raw.headers['content-type'] !== undefined) request.raw.headers['content-type'] = 'application/octet-stream'
  })
  for (const route of crudHttpRoutes(options.handlers)) {
    app.route({ method: route.method, url: route.path, handler: createFastifyHandler(route.handler, options) })
  }
}

/**
 * Serves the OpenAPI document and a docs page. Off unless registered: app.register(fastifyApiDocsPlugin, { prefix: '/docs', origin, document, access }).
 * `access` is required: `{ authenticate }` (the API's own check) or `{ public: true }`.
 */
export const fastifyApiDocsPlugin: FastifyPluginAsync<FastifyAdapterOptions & ApiDocsOptions> = async (app, options) => {
  validateNodeOptions(options)
  const handlers = createApiDocsHandlers(options)
  app.route({ method: 'GET', url: API_DOCS_PAGE_PATH, handler: createFastifyHandler(handlers.page, options) })
  app.route({ method: 'GET', url: API_DOCS_JSON_PATH, handler: createFastifyHandler(handlers.json, options) })
}
