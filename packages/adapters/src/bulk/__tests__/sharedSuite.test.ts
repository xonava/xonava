import { defineBulkSuite } from "../../../../testing/integration/shared/bulk.js"
import { sqliteDriver } from "./sqliteDriver"

/** The contract of the integration suites, so that it guards every unit run. */
defineBulkSuite("SQLite", sqliteDriver)
