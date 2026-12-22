import { existsSync } from "node:fs"
import { serve } from "@hono/node-server"
import mysql from "mysql2/promise"
import { createApp } from "./app.js"
import type { VerifiedLogin } from "./session.js"

// Reads .env when there is one (copy .env.example to .env); a variable already set in the shell wins.
if (existsSync(".env")) process.loadEnvFile(".env")

// Demo authentication only: three members of two tenants, picked by bearer token. Replace it with your own session check
// (a cookie, a JWT, your identity provider). Whatever it returns is trusted, so it must verify the caller.
const demoMembers: Record<string, VerifiedLogin> = {
  "alice-token": { userId: "alice", tenantId: "acme", sessionId: "demo-1" },
  "bob-token": { userId: "bob", tenantId: "acme", sessionId: "demo-2" },
  "carol-token": { userId: "carol", tenantId: "globex", sessionId: "demo-3" },
}

const pool = mysql.createPool(process.env.DATABASE_URL ?? "")
const app = createApp({
  pool,
  // Send this to your logging or error tracking; the response to the client stays a generic envelope.
  reportError: (error) => console.error(error),
  async verifyLogin(request) {
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "")
    return token === undefined ? undefined : demoMembers[token]
  },
})

const port = Number(process.env.PORT ?? 3000)
serve({ fetch: app.fetch, port }, () => console.log(`listening on http://localhost:${port}`))
