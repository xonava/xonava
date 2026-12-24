import { checkWebhookUrl, classifyWebhookHost, type WebhookUrlPolicy } from "./address"
import { WebhookTransportError, type WebhookTransport } from "./types"

/**
 * A transport over `fetch`, for runtimes that cannot resolve a name and connect to the checked address (Cloudflare
 * Workers). It refuses every IP literal and every local name, but a public name that resolves to a private address is not
 * detected here: the platform's own network rules must stop that. On Node.js use `createNodeWebhookTransport` from
 * `@xonava/adapters/node`, which checks and pins the resolved address.
 */
export function createFetchWebhookTransport(options: WebhookUrlPolicy & { readonly fetch?: typeof fetch } = {}): WebhookTransport {
  return {
    async send(request) {
      const checked = checkWebhookUrl(request.url, options)
      if ("refused" in checked) throw new WebhookTransportError("invalid_url", checked.refused)
      const local = options.allowLocalhost === true && checked.url.hostname === "localhost"
      if (!local && classifyWebhookHost(checked.url.hostname) === "ip") throw new WebhookTransportError("blocked_address", "IP literals are refused where the address cannot be pinned")
      const timeout = AbortSignal.timeout(request.timeoutMs)
      let response: Response
      try {
        response = await (options.fetch ?? fetch)(checked.url.href, {
          method: "POST",
          headers: { ...request.headers },
          body: request.body,
          redirect: "manual",
          signal: request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout]),
        })
      } catch {
        // The platform's message can name internal hosts, so it is not carried further.
        throw new WebhookTransportError(timeout.aborted ? "timeout" : "network", "the request failed")
      }
      await response.body?.cancel().catch(() => {})
      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) throw new WebhookTransportError("redirect", "redirects are refused")
      const retryAfter = response.headers.get("retry-after")
      return { status: response.status, ...(retryAfter === null ? {} : { retryAfter }) }
    },
  }
}
