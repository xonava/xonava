import { expect, it } from "vitest"
import type { FrameworkStartupCheck, SchemaGuard } from "@xonava/core/bootstrap"
import { ConfigurationError } from "@xonava/core/domain"

/** What was done to an otherwise fully migrated database (the version rows stay intact). */
export type SchemaDamage = "droppedColumn" | "alteredType" | "alteredNullability" | "droppedPrimaryKey" | "droppedTable"
export const SCHEMA_DAMAGES: readonly SchemaDamage[] = ["droppedColumn", "alteredType", "alteredNullability", "droppedPrimaryKey", "droppedTable"]

export interface FrameworkSchemaColumnsDriver {
  /** Message prefix of the dialect, e.g. "PostgreSQL". */
  readonly database: string
  /** The framework schema check of an intact (`undefined`) or damaged database, with the column comparison on or off. */
  check(damage: SchemaDamage | undefined, columns: boolean, datasourceKey?: string): FrameworkStartupCheck
  guard(damage: SchemaDamage | undefined, columns: boolean, datasourceKey?: string): SchemaGuard
  /** The parenthesized difference list the column comparison reports for each damage (names only). */
  readonly differences: Record<SchemaDamage, string>
}

const rejection = async (promise: Promise<unknown>): Promise<Error> => {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ConfigurationError)
  return error as Error
}

/** The opt-in column comparison on a real database: off by default, and it never reports more than table and column names. */
export function defineFrameworkSchemaColumnsScenarios(driver: FrameworkSchemaColumnsDriver): void {
  const refusal = (damage: SchemaDamage) => `${driver.database} framework schema differs from the shipped schema (${driver.differences[damage]}). Fix: apply the reference migrations, or correct the datasource configuration.`

  it("passes an intact database with the column comparison on and off", async () => {
    await expect(driver.check(undefined, true).check()).resolves.toBeUndefined()
    await expect(driver.check(undefined, false).check()).resolves.toBeUndefined()
    await expect(driver.guard(undefined, true).assert()).resolves.toBeUndefined()
  })

  for (const damage of SCHEMA_DAMAGES) {
    it(`passes a database with ${damage} while the column comparison is off, because every migration id is still recorded`, async () => {
      await expect(driver.check(damage, false).check()).resolves.toBeUndefined()
      await expect(driver.guard(damage, false).assert()).resolves.toBeUndefined()
    })

    it(`fails a database with ${damage} once the column comparison is on, naming tables and columns only`, async () => {
      expect((await rejection(driver.check(damage, true).check())).message).toBe(refusal(damage))
      const guard = driver.guard(damage, true, "reporting")
      expect((await rejection(guard.assert())).message).toBe(`framework schema check failed for datasource reporting: ${refusal(damage).replace(/\.? Fix: /, ". Fix: for datasource reporting, ")}`)
      // The guard fails closed on every call.
      expect((await rejection(guard.assert())).message).toBe(`framework schema check failed for datasource reporting: ${refusal(damage).replace(/\.? Fix: /, ". Fix: for datasource reporting, ")}`)
    })
  }
}
