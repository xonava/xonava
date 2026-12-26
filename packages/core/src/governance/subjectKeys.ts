import { ValidationError } from "../domain/errors"
import type { FieldKeySource } from "../encryption/keys"

/** A subject's data key, wrapped by the tenant's field key. `wrapped` is null once destroyed, and the row stays. */
export interface SubjectKeyRecord {
  readonly tenantId: string
  readonly subjectType: string
  readonly subjectId: string
  readonly wrappedBy: string | null
  readonly wrapped: string | null
}

export interface SubjectKeyStore {
  get(tenantId: string, subjectType: string, subjectId: string): Promise<SubjectKeyRecord | undefined>
  /** Inserts unless a row exists, and returns the stored row, so concurrent writers agree on one key. */
  create(record: SubjectKeyRecord): Promise<SubjectKeyRecord>
  /** Clears the wrapped key, inserting a destroyed row when there was none. Idempotent. */
  destroy(tenantId: string, subjectType: string, subjectId: string): Promise<void>
}

/** What a value of a destroyed key reads as. */
export interface ErasedValue { readonly erased: true }
export const ERASED: ErasedValue = Object.freeze({ erased: true })
export const isErasedValue = (value: unknown): value is ErasedValue => value === ERASED

export const SUBJECT_ENVELOPE_PREFIX = "xsub1."

export interface SubjectRef {
  readonly tenantId: string
  readonly subjectType: string
  readonly subjectId: string
}

export class SubjectKeyDestroyedError extends ValidationError {
  constructor() { super("The subject's data key was destroyed: nothing more can be written for this subject.") }
}

export interface SubjectKeys {
  encrypt(subject: SubjectRef, value: string): Promise<string>
  /** `ERASED` once the key is destroyed. A value that is not this subject's envelope is refused. */
  decrypt(subject: SubjectRef, envelope: string): Promise<string | ErasedValue>
  destroy(subject: SubjectRef): Promise<void>
}

const base64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes))
const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
const aad = (subject: SubjectRef): Uint8Array<ArrayBuffer> => new TextEncoder().encode(JSON.stringify([subject.tenantId, subject.subjectType, subject.subjectId]))
const aes = (material: Uint8Array): Promise<CryptoKey> => globalThis.crypto.subtle.importKey("raw", new Uint8Array(material), "AES-GCM", false, ["encrypt", "decrypt"])

async function seal(key: CryptoKey, subject: SubjectRef, plain: Uint8Array<ArrayBuffer>): Promise<string> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const out = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(subject) }, key, plain))
  return `${base64(iv)}.${base64(out)}`
}

async function open(key: CryptoKey, subject: SubjectRef, sealed: string): Promise<Uint8Array<ArrayBuffer>> {
  const [iv, data] = sealed.split(".")
  if (!iv || !data) throw new ValidationError("Not a subject-encrypted value")
  return new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(iv), additionalData: aad(subject) }, key, fromBase64(data)))
}

/** Per-subject data keys under the tenant's field key. Keys are read on every use, so destruction takes effect at once. */
export function createSubjectKeys(store: SubjectKeyStore, keys: FieldKeySource): SubjectKeys {
  const scope = (tenantId: string) => ({ purpose: "encryption", tenantId }) as const
  async function dataKey(subject: SubjectRef, record: SubjectKeyRecord): Promise<CryptoKey | undefined> {
    if (record.wrapped === null || record.wrappedBy === null) return undefined
    const wrapping = await keys.keyById(scope(subject.tenantId), record.wrappedBy)
    return aes(await open(await aes(wrapping.material), subject, record.wrapped))
  }
  const read = (subject: SubjectRef) => store.get(subject.tenantId, subject.subjectType, subject.subjectId)
  return Object.freeze({
    async encrypt(subject: SubjectRef, value: string) {
      let record = await read(subject)
      if (record === undefined) {
        const wrapping = await keys.currentKey(scope(subject.tenantId))
        const material = globalThis.crypto.getRandomValues(new Uint8Array(32))
        record = await store.create({ ...subject, wrappedBy: wrapping.id, wrapped: await seal(await aes(wrapping.material), subject, material) })
      }
      const key = await dataKey(subject, record)
      if (key === undefined) throw new SubjectKeyDestroyedError()
      return SUBJECT_ENVELOPE_PREFIX + await seal(key, subject, new TextEncoder().encode(value))
    },
    async decrypt(subject: SubjectRef, envelope: string) {
      if (!envelope.startsWith(SUBJECT_ENVELOPE_PREFIX)) throw new ValidationError("Not a subject-encrypted value")
      const record = await read(subject)
      if (record === undefined) throw new ValidationError("The subject has no data key")
      const key = await dataKey(subject, record)
      if (key === undefined) return ERASED
      return new TextDecoder("utf-8", { ignoreBOM: true }).decode(await open(key, subject, envelope.slice(SUBJECT_ENVELOPE_PREFIX.length)))
    },
    destroy: (subject: SubjectRef) => store.destroy(subject.tenantId, subject.subjectType, subject.subjectId),
  })
}
