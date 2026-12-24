/**
 * A KV namespace with Cloudflare's expiry and, on demand, its eventual visibility: with `delayed` on, a write becomes
 * visible to reads only after `propagate()`, so a reader sees what was there before (the stale read of a cached edge).
 */
export class FakeKv {
  private readonly origin = new Map<string, { value: string; expiresAt?: number }>()
  private readonly edge = new Map<string, { value: string; expiresAt?: number } | undefined>()
  readonly counts = { get: 0, put: 0, delete: 0 }
  delayed = false

  private live(entry: { value: string; expiresAt?: number } | undefined): string | undefined {
    return entry && (entry.expiresAt === undefined || entry.expiresAt > Date.now()) ? entry.value : undefined
  }

  private hold(key: string): void {
    if (this.delayed && !this.edge.has(key)) this.edge.set(key, this.origin.get(key))
  }

  /** Makes every write visible, or the writes of one key: keys reach an edge independently of each other. */
  propagate(key?: string): void {
    if (key === undefined) this.edge.clear()
    else this.edge.delete(key)
  }

  keys(): string[] {
    return [...this.origin.keys()].filter((key) => this.live(this.origin.get(key)) !== undefined).sort()
  }

  raw(key: string): unknown {
    const value = this.live(this.origin.get(key))
    return value === undefined ? undefined : JSON.parse(value)
  }

  hasExpiry(key: string): boolean {
    return this.origin.get(key)?.expiresAt !== undefined
  }

  get(key: string): Promise<unknown> {
    this.counts.get++
    const value = this.live(this.edge.has(key) ? this.edge.get(key) : this.origin.get(key))
    return Promise.resolve(value === undefined ? null : JSON.parse(value))
  }

  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    this.counts.put++
    this.hold(key)
    this.origin.set(key, options?.expirationTtl === undefined ? { value } : { value, expiresAt: Date.now() + options.expirationTtl * 1000 })
    return Promise.resolve()
  }

  delete(key: string): Promise<void> {
    this.counts.delete++
    this.hold(key)
    this.origin.delete(key)
    return Promise.resolve()
  }

  list(options?: { prefix?: string }): Promise<{ keys: { name: string }[]; list_complete: boolean }> {
    return Promise.resolve({ keys: this.keys().filter((key) => key.startsWith(options?.prefix ?? "")).map((name) => ({ name })), list_complete: true })
  }
}
