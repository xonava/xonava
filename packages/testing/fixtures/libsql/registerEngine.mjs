// Preloaded into the crash workers (node --import): resolves "miniflare" to the libSQL engine, as the vitest configs do.
import { registerHooks } from "node:module"

const engine = new URL("./engine.mjs", import.meta.url).href

registerHooks({ resolve: (specifier, context, next) => (specifier === "miniflare" ? { url: engine, format: "module", shortCircuit: true } : next(specifier, context)) })
