import type { Hono } from "hono"
import { createApp } from "./app.js"
import type { VerifiedLogin } from "./session.js"

export interface Env {
  DB: D1Database
}

// Demo authentication only: three members of two tenants, picked by bearer token. Replace it with your own session check
// (a cookie, a JWT, your identity provider). Whatever it returns is trusted, so it must verify the caller.
const demoMembers: Record<string, VerifiedLogin> = {
  "alice-token": { userId: "alice", tenantId: "acme", sessionId: "demo-1" },
  "bob-token": { userId: "bob", tenantId: "acme", sessionId: "demo-2" },
  "carol-token": { userId: "carol", tenantId: "globex", sessionId: "demo-3" },
}

const apps = new WeakMap<D1Database, Hono>()

export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    let app = apps.get(env.DB)
    if (!app) {
      app = createApp({
        db: env.DB,
        // Send this to your logging or error tracking; the response to the client stays a generic envelope.
        reportError: (error) => console.error(error),
        async verifyLogin(incoming) {
          const token = incoming.headers.get("authorization")?.replace(/^Bearer /, "")
          return token === undefined ? undefined : demoMembers[token]
        },
      })
      apps.set(env.DB, app)
    }
    return app.fetch(request)
  },
}
