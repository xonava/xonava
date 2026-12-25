import { readShippedMigrations } from "./frameworkSchemaShape.js"

/** The tables of the legal-holds and governance domains without their records, for suites that create only the framework tables they use. */
export async function governanceTablesSql(database: "postgres" | "mysql" | "d1"): Promise<string> {
  const files = (await readShippedMigrations(database)).filter((file) => /^(legal-holds|governance)\//.test(file.name))
  return files.flatMap((file) => file.sql.split("\n")).filter((line) => !line.startsWith("--") && !line.includes("xonava_schema_version")).join("\n")
}

export const governanceTablesStatements = async (database: "postgres" | "mysql" | "d1"): Promise<string[]> => (await governanceTablesSql(database)).split(";").map((statement) => statement.trim()).filter(Boolean)
