import { STARTER_TEMPLATES } from "./templates.generated"
import type { PlannedFile } from "./files"
import type { StarterDatabase } from "./names"

/** The file that marks a directory as a project made by `xonava init`, so `generate entity` knows its database. */
export const PROJECT_MARKER = "xonava.project.json"

const DESCRIPTIONS: Readonly<Record<StarterDatabase, { stack: string; run: string[]; test: string[] }>> = {
  pg: {
    stack: "Hono and PostgreSQL on Node",
    run: ["npm install", "npm run migrate", "npm start"],
    test: ["npm test"],
  },
  mysql: {
    stack: "Hono and MySQL 8 on Node",
    run: ["npm install", "npm run migrate", "npm start"],
    test: ["npm test"],
  },
  d1: {
    stack: "Hono on a Cloudflare Worker and D1",
    run: ["npm install", "npm run dev"],
    test: ["npm test"],
  },
}

/** The settings file, with placeholders only. npm run migrate, npm start and npm run dev read .env; npm test reads .env.test only. */
const ENV_EXAMPLE: Readonly<Record<StarterDatabase, string>> = {
  pg: [
    "# Copy this file to .env (the application) and to .env.test (npm test), then edit them. Placeholders only: never commit them.",
    "# A variable already set in the shell wins over the file.",
    "DATABASE_URL=postgres://user:password@localhost:5432/app",
    "PORT=3000",
    "",
  ].join("\n"),
  mysql: [
    "# Copy this file to .env (the application) and to .env.test (npm test), then edit them. Placeholders only: never commit them.",
    "# A variable already set in the shell wins over the file.",
    "DATABASE_URL=mysql://user:password@127.0.0.1:3306/app",
    "PORT=3000",
    "",
  ].join("\n"),
  d1: [
    "# Copy this file to .env to change the port. The Worker keeps its D1 database in .state/ when run with npm run dev.",
    "PORT=8787",
    "",
  ].join("\n"),
}

const GITIGNORE = "node_modules/\ndist/\n.state/\n.wrangler/\n.env\n.env.test\n"

/** The package manifest: the example's, with the project's name and each @xonava package at the installed version. */
export function projectPackageJson(database: StarterDatabase, name: string, xonavaVersion: string): string {
  const template = STARTER_TEMPLATES[database]
  const manifest = template.manifest as Record<string, unknown> & { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
  const xonava = (dependencies: Record<string, string> | undefined) => Object.fromEntries(Object.entries(dependencies ?? {}).map(([key, version]) => [key, key.startsWith("@xonava/") ? `^${xonavaVersion}` : version]))
  const pkg = {
    name,
    version: "0.1.0",
    private: true,
    description: `${name}: ${DESCRIPTIONS[database].stack}, with a trusted session, an ABAC ownership policy, CRUD and one custom operation.`,
    ...manifest,
    dependencies: xonava(manifest.dependencies),
    devDependencies: xonava(manifest.devDependencies),
  }
  return `${JSON.stringify(pkg, null, 2)}\n`
}

export function projectReadme(database: StarterDatabase, name: string): string {
  const info = DESCRIPTIONS[database]
  const example = STARTER_TEMPLATES[database].example
  return [
    `# ${name}`,
    "",
    `A multi-tenant task list on ${info.stack}, made by \`xonava init\`. Members create tasks and see, change, complete and delete only their own. The code is copied from the \`${example}\` example of the xonava repository, with its documentation comments removed.`,
    "",
    "| File | Purpose |",
    "| --- | --- |",
    "| `src/task.ts` | The table and the entity |",
    "| `src/authorization.ts` | The ABAC catalog, the ownership policy and the adapter dependencies |",
    "| `src/session.ts` | The trusted session: who the caller is, in which tenant |",
    "| `src/completeTask.ts` | The `complete` mutation: its route, its permission and its work |",
    "| `src/app.ts` | Persistence and routes as a Hono app |",
    `| \`migrations/\` | This application's SQL migrations, applied after the framework's own${database === "d1" ? "" : " (`npm run migrate`)"} |`,
    "| `test/tasks.test.ts` | Tests against a real database (or local D1), with `@xonava/testing` for the policy |",
    "| `.env.example` | The settings the application reads, with placeholders only |",
    "",
    "## Run it",
    "",
    ...(database === "d1" ? [] : [
      "1. Copy `.env.example` to `.env` and edit `DATABASE_URL`. On Windows: `copy .env.example .env`. On macOS or Linux: `cp .env.example .env`.",
      "",
    ]),
    `${database === "d1" ? "1" : "2"}. Run the commands:`,
    "",
    "```sh",
    ...info.run,
    "```",
    "",
    "`alice-token` and `bob-token` are two members of tenant `acme`, `carol-token` belongs to `globex`. Replace the demo login in `src/server.ts` (or `src/worker.ts`) before you deploy.",
    "",
    "## Test it",
    "",
    ...(database === "d1" ? [] : [
      "`npm test` runs against a database of its own, read from `.env.test`, and never from `.env`: it drops and recreates the test schema or database, so point it at a throwaway server.",
      "",
      "1. Copy `.env.example` to `.env.test` and set `DATABASE_URL` to a throwaway database. On Windows: `copy .env.example .env.test`. On macOS or Linux: `cp .env.example .env.test`.",
      "2. Run the tests:",
      "",
    ]),
    "```sh",
    ...info.test,
    "```",
    "",
    "## Add an entity",
    "",
    "```sh",
    "npx xonava generate entity invoices --field title:string --field paid:boolean --dry-run",
    "```",
    "",
    "`xonava generate entity` writes the entity, its table, its migration and a test that checks the default deny policy. It never overwrites a file. It prints the lines you wire by hand (the route and the policy), because it does not edit `src/app.ts` or `src/authorization.ts` for you.",
    "",
  ].join("\n")
}

/** Every file of a new project: the examples' files, then the package, README, environment example, ignore list and marker. */
export function planProject(database: StarterDatabase, name: string, xonavaVersion: string): PlannedFile[] {
  const template = STARTER_TEMPLATES[database]
  const files: PlannedFile[] = Object.entries(template.files).map(([path, content]) => ({ path, content }))
  files.push({ path: "package.json", content: projectPackageJson(database, name, xonavaVersion) })
  files.push({ path: "README.md", content: projectReadme(database, name) })
  files.push({ path: ".env.example", content: ENV_EXAMPLE[database] })
  files.push({ path: ".gitignore", content: GITIGNORE })
  files.push({ path: PROJECT_MARKER, content: `${JSON.stringify({ database, generatedBy: `xonava@${xonavaVersion}` }, null, 2)}\n` })
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}
