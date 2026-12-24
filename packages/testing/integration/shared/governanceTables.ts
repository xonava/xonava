import { readShippedMigrations } from "./frameworkSchemaShape.js"

/**
 * The data governance migration without its schema-version row, for suites that create only the framework tables they use:
 * every framework delete reads the legal-holds tables.
 */
export async function governanceTablesSql(database: "postgres" | "mysql" | "d1"): Promise<string> {
  const migration = (await readShippedMigrations(database)).find((file) => file.name.endsWith("_data_governance.sql"))
  if (!migration) throw new Error(`No data governance migration for ${database}`)
  return migration.sql.split("\n").filter((line) => !line.startsWith("--") && !line.includes("xonava_schema_version")).join("\n")
}

export const governanceTablesStatements = async (database: "postgres" | "mysql" | "d1"): Promise<string[]> => (await governanceTablesSql(database)).split(";").map((statement) => statement.trim()).filter(Boolean)
