import { ConfigurationError, ValidationError } from "../domain/errors"
import type { EntityDescriptor, PersistenceProvider } from "../persistence/provider"
import { ERASED, SUBJECT_ENVELOPE_PREFIX, type SubjectKeys, type SubjectRef } from "./subjectKeys"

type Row = Record<string, unknown>

/**
 * Encrypts the `destroy-key` fields of governed entities with the subject's own key on the way in, and decrypts on the way out
 * (`ERASED` after destruction). It offers only `findById`, `findMany`, `insert` and `update` for such an entity; any other method
 * is refused rather than passed through with plaintext.
 */
export function withSubjectKeys(provider: PersistenceProvider, tenantId: string, keys: SubjectKeys): PersistenceProvider {
  const wrap = (entity: EntityDescriptor<unknown>) => {
    const inner = provider.repository(entity as never) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    const rules = entity.governance
    const fields = Object.entries(rules?.personalFields ?? {}).filter(([, action]) => action === "destroy-key").map(([field]) => field)
    if (fields.length === 0) return inner
    const subject = rules!.subject!
    const refOf = (row: Row): SubjectRef => {
      const id = row[subject.field]
      if (id === null || id === undefined) throw new ValidationError(`Entity "${entity.name}" needs "${subject.field}" to encrypt its subject fields`)
      return { tenantId, subjectType: subject.type, subjectId: String(id) }
    }
    const out = async (row: unknown): Promise<unknown> => {
      if (row === null || typeof row !== "object") return row
      const copy: Row = { ...(row as Row) }
      for (const field of fields) {
        const value = copy[field]
        if (typeof value === "string" && value.startsWith(SUBJECT_ENVELOPE_PREFIX)) copy[field] = await keys.decrypt(refOf(copy), value)
      }
      return copy
    }
    const into = async (data: Row, ref: () => Promise<SubjectRef>): Promise<Row> => {
      const copy = { ...data }
      for (const field of fields) {
        const value = copy[field]
        if (value === ERASED) throw new ValidationError(`"${field}" is erased and cannot be written back`)
        if (typeof value === "string") copy[field] = await keys.encrypt(await ref(), value)
      }
      return copy
    }
    const methods: Record<string, (...args: unknown[]) => Promise<unknown>> = {
      findById: async (...args) => out(await inner.findById!(...args)),
      findMany: async (...args) => {
        const result = await inner.findMany!(...args) as { rows: unknown[] }
        return { ...result, rows: await Promise.all(result.rows.map(out)) }
      },
      insert: async (data, io) => out(await inner.insert!(await into(data as Row, async () => refOf(data as Row)), io)),
      update: async (id, data, options, io) => {
        const sealed = await into(data as Row, async () => {
          const current = await inner.findById!(id) as Row | null
          if (current === null) throw new ValidationError(`Entity "${entity.name}" row not found`)
          return refOf(current)
        })
        return out(await inner.update!(id, sealed, options, io))
      },
      delete: (...args) => inner.delete!(...args),
    }
    return new Proxy(methods, { get: (target, name) => {
      if (typeof name !== "string" || name === "then") return undefined
      if (name in target) return target[name]
      if (inner[name] === undefined) return undefined
      return () => Promise.reject(new ConfigurationError(`"${name}" is not offered for entity "${entity.name}", which has destroy-key fields. Fix: use findById, findMany, insert or update.`))
    } })
  }
  return { dialect: provider.dialect, capabilities: provider.capabilities, repository: wrap as never }
}
