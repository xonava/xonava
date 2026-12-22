import { PersistenceError } from "../domain/errors"
import { decodeExecutionScopeId } from "../domain/executionScope"
import type { TemporalHistoryStore, TemporalResource } from "../temporal/types"
import type { FieldEncryption, FieldEncryptionSession } from "./fieldEncryption"

type State = Readonly<Record<string, unknown>>
const SEALED = "$xonavaSealed"

/**
 * A temporal history store whose state is sealed under the resource tenant's key: your code writes history, so wrap the
 * store wherever a history holds encrypted fields. The whole state is sealed, bound to the scope, entity type and id.
 * Reading a state that is not sealed is refused; history written before the wrapper is read through the unwrapped store.
 */
export function createEncryptedTemporalHistoryStore<T extends State = State>(store: TemporalHistoryStore<T>, encryption: FieldEncryption): TemporalHistoryStore<T> {
  const context = (resource: TemporalResource) => {
    const scope = decodeExecutionScopeId(resource.scopeId)
    return { kind: "temporal", tenantId: scope.kind === "tenant" ? scope.tenantId : null, id: JSON.stringify([resource.scopeId, resource.entityType, resource.entityId]) }
  }
  const sealed = async <V extends TemporalResource & { readonly state: T | null }>(value: V, session: FieldEncryptionSession): Promise<V> =>
    value.state === null ? value : { ...value, state: { [SEALED]: await session.sealDocument(context(value), JSON.stringify(value.state)) } as unknown as T }
  const opened = async <V extends TemporalResource & { readonly state: T | null }>(value: V, session: FieldEncryptionSession): Promise<V> => {
    if (value.state === null) return value
    const envelope = (value.state as State)[SEALED]
    if (typeof envelope !== "string") throw new PersistenceError("A temporal state read through the encrypted store is not sealed")
    return { ...value, state: JSON.parse(await session.openDocument(context(value), envelope)) as T }
  }
  return Object.freeze({
    async append(revision, io) {
      const session = encryption.session()
      return opened(await store.append(await sealed(revision as typeof revision & TemporalResource, session), io), session)
    },
    async saveSnapshot(snapshot, io) {
      await store.saveSnapshot(await sealed(snapshot, encryption.session()), io)
    },
    async latestSnapshot(resource, asOf, io) {
      const found = await store.latestSnapshot(resource, asOf, io)
      return found === null ? null : opened(found, encryption.session())
    },
    async revisions(resource, options, io) {
      const page = await store.revisions(resource, options, io)
      const session = encryption.session()
      return { ...page, items: await Promise.all(page.items.map((item) => opened(item, session))) }
    },
  } satisfies TemporalHistoryStore<T>)
}
