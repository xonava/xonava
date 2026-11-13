import { UnavailableError } from "@xonava/core/domain"
import type { ObjectStore } from "@xonava/core/object-store"
import { InMemoryObjectStore } from "@xonava/adapters/storage"
import { runObjectStoreContractTests } from "../src/index"

const providerFailureText = "provider-secret-7f3a"

// Models a store whose provider failures were already mapped to UnavailableError without provider text.
function createFailingObjectStore(): ObjectStore {
  const unavailable = async (): Promise<never> => {
    throw new UnavailableError("object store is unavailable")
  }
  return { put: unavailable, get: unavailable, head: unavailable, delete: unavailable }
}

runObjectStoreContractTests("in-memory object store", {
  createStore: () => new InMemoryObjectStore(),
  createFailingStore: createFailingObjectStore,
  providerFailureText,
})

/**
 * A store that returns every body as a ReadableStream delivered in two chunks, as R2 and other network stores do, so the
 * contract's checks also run against streamed reads and not only against in-memory byte arrays.
 */
function withStreamedBodies(store: ObjectStore): ObjectStore {
  const split = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes.slice(0, 1))
      if (bytes.byteLength > 1) controller.enqueue(bytes.slice(1))
      controller.close()
    },
  })
  return {
    put: (input) => store.put(input),
    head: (reference) => store.head(reference),
    delete: (reference) => store.delete(reference),
    async get(reference) {
      const read = await store.get(reference)
      if (!read) return read
      if (!(read.body instanceof Uint8Array)) throw new Error("expected the in-memory store to return bytes")
      return { ...read, body: split(read.body) }
    },
  }
}

runObjectStoreContractTests("object store with streamed reads", {
  createStore: () => withStreamedBodies(new InMemoryObjectStore()),
})
