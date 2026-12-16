import { ConfigurationError } from "../domain/errors.js"
import type { Principal } from "../domain/principal.js"
import type { CompiledRouteBindingRef, RouteExposure } from "../domain/routeExposure.js"
import type { ExecutionScope } from "../domain/executionScope.js"

export type { CompiledRouteBindingRef } from "../domain/routeExposure.js"

export type CompiledScopeResolutionPlan =
  | { readonly kind: "fixed"; readonly scope: ExecutionScope }
  | {
      readonly kind: "resolver"
      readonly resolverKey: string
      readonly allowedTargetKinds: readonly ExecutionScope["kind"][]
    }

export interface CompiledRouteBinding {
  readonly routeKey: string
  readonly definitionVersion: number
  readonly transport: "http"
  readonly method: string
  readonly pathTemplate: string
  readonly exposure: RouteExposure
  readonly operationKey: string
  readonly scopeResolution: CompiledScopeResolutionPlan
  readonly anonymousPrincipal:
    | { readonly allowed: false }
    | { readonly allowed: true; readonly principal: Principal }
  readonly inputPolicy: Readonly<Record<string, unknown>>
  readonly outputPolicy: Readonly<Record<string, unknown>>
  readonly mutation:
    | { readonly allowed: false }
    | { readonly allowed: true }
  readonly authorizationPlanKey: string
}

export function compiledRouteBindingRef(route: CompiledRouteBinding): CompiledRouteBindingRef {
  if (route.routeKey.trim().length === 0 || !Number.isSafeInteger(route.definitionVersion) || route.definitionVersion < 1) {
    throw new ConfigurationError("Compiled route binding refused: its routeKey is empty or its definitionVersion is not a positive integer, so the route cannot be identified. Fix: give the binding a non-empty routeKey and a definitionVersion of at least 1.")
  }
  if (route.operationKey.trim().length === 0) throw new ConfigurationError("Compiled route binding refused: its operationKey is empty, so no operation can be bound. Fix: set operationKey to the key of a registered operation.")
  return Object.freeze({ routeKey: route.routeKey, definitionVersion: route.definitionVersion, operationKey: route.operationKey })
}
