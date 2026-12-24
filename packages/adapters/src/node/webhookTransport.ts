/**
 * The Node.js webhook transport. It resolves the name once, refuses it if any address is not publicly routable, and
 * connects to a checked address with the original host name in `Host` and SNI, so a second DNS answer cannot redirect
 * the request (DNS rebinding). Redirects are not followed and no response body is read.
 */
import { lookup as dnsLookup } from "node:dns/promises"
import http from "node:http"
import https from "node:https"
import { isIP, type LookupFunction } from "node:net"
import { checkWebhookUrl, isPublicAddress, WebhookTransportError, type WebhookTransport, type WebhookUrlPolicy } from "@xonava/core/webhooks"

export interface NodeWebhookTransportOptions extends WebhookUrlPolicy {
  /** Every address of a host name. Default: the system resolver, as `dns.lookup` with `all`. */
  readonly resolve?: (hostname: string) => Promise<readonly string[]>
  /**
   * Which addresses may be connected to. Default: publicly routable only. Widen it only for destinations you operate,
   * for example a fixed private network; a tenant chooses the URL.
   */
  readonly isAllowedAddress?: (address: string) => boolean
  /** Extra certificate authorities, for destinations with a private one. Certificates are always verified. */
  readonly ca?: string | readonly string[]
}

/** Headers larger than this fail the attempt. */
const MAX_HEADER_BYTES = 16 * 1024

const systemResolve = async (hostname: string): Promise<readonly string[]> => (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address)

const isLoopback = (address: string): boolean => address === "::1" || (isIP(address) === 4 && address.startsWith("127."))

function errorClass(error: NodeJS.ErrnoException): "tls" | "connect" | "network" {
  const code = String(error.code ?? "")
  if (/CERT|TLS|SSL|ALTNAME|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return "tls"
  return /^(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL|ECONNRESET)$/.test(code) ? "connect" : "network"
}

export function createNodeWebhookTransport(options: NodeWebhookTransportOptions = {}): WebhookTransport {
  const resolve = options.resolve ?? systemResolve
  const allowed = options.isAllowedAddress ?? isPublicAddress
  return {
    async send(request) {
      const checked = checkWebhookUrl(request.url, options)
      if ("refused" in checked) throw new WebhookTransportError("invalid_url", checked.refused)
      const url = checked.url
      const local = options.allowLocalhost === true && url.hostname === "localhost"
      const hostname = url.hostname.replace(/^\[|\]$/g, "")
      // One budget for resolution, connection and response.
      const timeout = AbortSignal.timeout(request.timeoutMs)
      const signal = request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout])
      const aborted = (): WebhookTransportError => new WebhookTransportError(timeout.aborted ? "timeout" : "network", "the attempt was aborted")

      let addresses: readonly string[]
      if (isIP(hostname) !== 0) addresses = [hostname]
      else {
        let onAbort: (() => void) | undefined
        try {
          addresses = await Promise.race([
            resolve(hostname),
            new Promise<never>((_, reject) => { onAbort = () => reject(aborted()); if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true }) }),
          ])
        } catch (error) {
          throw error instanceof WebhookTransportError ? error : new WebhookTransportError("dns", "the host name did not resolve")
        } finally {
          if (onAbort !== undefined) signal.removeEventListener("abort", onAbort)
        }
      }
      if (addresses.length === 0) throw new WebhookTransportError("dns", "the host name has no address")
      // All or nothing: a name that also points inside is not trusted for its other answers.
      if (!addresses.every((address) => isIP(address) !== 0 && (allowed(address) || (local && isLoopback(address))))) throw new WebhookTransportError("blocked_address", "the destination address is not allowed")

      const address = addresses[0]!
      const family = isIP(address)
      // Node asks this instead of DNS when it connects, so only the checked address can be reached.
      const lookup: LookupFunction = (_hostname, lookupOptions, callback) => {
        if (lookupOptions.all) callback(null, [{ address, family }])
        else callback(null, address, family)
      }
      const client = url.protocol === "https:" ? https : http
      return new Promise((done, fail) => {
        const outgoing = client.request({
          protocol: url.protocol,
          hostname,
          port: url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port),
          path: `${url.pathname}${url.search}`,
          method: "POST",
          headers: { ...request.headers, host: url.host, "content-length": String(Buffer.byteLength(request.body)) },
          lookup,
          // A pooled connection would skip the check above.
          agent: false,
          signal,
          maxHeaderSize: MAX_HEADER_BYTES,
          ...(url.protocol === "https:" ? { servername: isIP(hostname) === 0 ? hostname : "", rejectUnauthorized: true, ...(options.ca === undefined ? {} : { ca: options.ca as string | string[] }) } : {}),
        }, (response) => {
          const status = response.statusCode ?? 0
          const retryAfter = response.headers["retry-after"]
          response.destroy()
          if (status >= 300 && status < 400) fail(new WebhookTransportError("redirect", "redirects are refused"))
          else done({ status, ...(retryAfter === undefined ? {} : { retryAfter }) })
        })
        outgoing.on("error", (error: NodeJS.ErrnoException) => fail(signal.aborted ? aborted() : new WebhookTransportError(errorClass(error), "the request failed")))
        outgoing.end(request.body)
      })
    },
  }
}
