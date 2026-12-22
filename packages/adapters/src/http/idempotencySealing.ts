import { PersistenceError } from "@xonava/core/domain"
import { DOCUMENT_ENVELOPE_PREFIX, type FieldEncryption } from "@xonava/core/encryption"
import type { SerializedResponse } from "./idempotency"

/**
 * What an idempotency row holds. With field encryption the replayable response, which may carry decrypted values, is sealed
 * under the tenant's key and bound to its scope and key; the request fingerprint is keyed, so a database dump cannot be used
 * to guess a submitted value by hashing candidates.
 */
export interface IdempotencySealing {
  fingerprint(digest: string): Promise<string>
  seal(response: SerializedResponse): Promise<SerializedResponse>
  open(response: SerializedResponse): Promise<SerializedResponse>
}

const sealed = (response: SerializedResponse): boolean => typeof response?.body === "string" && response.body.startsWith(DOCUMENT_ENVELOPE_PREFIX)

export const PLAIN_IDEMPOTENCY: IdempotencySealing = Object.freeze({
  fingerprint: async (digest: string) => digest,
  seal: async (response: SerializedResponse) => response,
  async open(response: SerializedResponse) {
    if (sealed(response)) throw new PersistenceError("A stored idempotent response is encrypted and this handler's persistence provider has no field encryption")
    return response
  },
})

export function idempotencySealing(encryption: FieldEncryption | undefined, tenantId: string | null, scope: string, key: string): IdempotencySealing {
  if (encryption === undefined) return PLAIN_IDEMPOTENCY
  const context = { kind: "idempotency", tenantId, id: JSON.stringify([scope, key]) }
  return Object.freeze({
    fingerprint: (digest: string) => encryption.session().fingerprint(tenantId, digest),
    seal: async (response: SerializedResponse) => ({ ...response, body: await encryption.session().sealDocument(context, response.body) }),
    // A row written before encryption was turned on is not sealed and replays as it is.
    open: async (response: SerializedResponse) => sealed(response) ? { ...response, body: await encryption.session().openDocument(context, response.body) } : response,
  })
}
