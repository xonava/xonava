---
"@xonava/core": patch
"@xonava/adapters": patch
---

OpenFeature alignment for feature flags, additive and opt-in. `@xonava/adapters/openfeature` adds `createOpenFeatureFlagProvider` (a Xonava `FeatureFlagProvider` over an OpenFeature client), `createXonavaOpenFeatureProvider` (an OpenFeature server `Provider` over a Xonava provider) and `createOpenFeatureTelemetryHook`; `@openfeature/server-sdk` is an optional peer dependency loaded only by that subpath, and core gains no dependency. `@xonava/core/feature-flags` adds the documented flat evaluation-context mapping (`featureFlagContextFromOperation`, `validateFeatureFlagContext`, `toFlatFeatureFlagContext`, `fromFlatFeatureFlagContext`), `createGuardedFeatureFlagProvider` (fact validation, stale-fact re-evaluation, fail-closed errors) and the `feature_flag.evaluated` telemetry event.
