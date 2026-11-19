/** Types for the adapter profile table (adapterProfiles.mjs), which the TypeScript integration tests import. */
export type BuiltInAdapterKey = "pg" | "mysql" | "d1"

export interface AdapterProfile {
  readonly key: BuiltInAdapterKey
  readonly packageName: string
  readonly directory: string
  readonly entries: readonly string[]
  readonly migrations: string
  readonly requirementsKey: "postgresql" | "mysql" | "d1"
  readonly topology: { readonly mode: string; readonly limits: Readonly<Record<string, number>>; readonly assumptions: readonly string[] }
  readonly failureBehavior: { readonly startupWhenRequired: "reject-configuration" | "not-applicable"; readonly runtimeIfTopologyChanges: "fail-closed" | "typed-capability-error" | "not-applicable" }
}

export declare const ADAPTER_PROFILES: Readonly<Record<BuiltInAdapterKey, AdapterProfile>>
export declare const ADAPTER_KEYS: readonly BuiltInAdapterKey[]
