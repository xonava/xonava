import { randomBytes } from "node:crypto"
import { pgCertificationUrl } from "../integration/pg/database.js"
import { describeOperationBoundaryCrashes } from "./operationBoundarySuite.js"

// Tables carry a unique per-run prefix, so concurrent suites sharing the database never see these rows.
describeOperationBoundaryCrashes("PostgreSQL operation boundary crashes", {
  worker: "operationBoundaryPgWorker.mjs",
  open: async () => ({ target: pgCertificationUrl(), prefix: `bx_${randomBytes(5).toString("hex")}`, cleanup: async () => undefined }),
})
