import { randomBytes } from "node:crypto"
import { mysqlCertificationUrl } from "../integration/mysql/database.js"
import { describeOperationBoundaryCrashes } from "./operationBoundarySuite.js"

// Tables carry a unique per-run prefix, so concurrent suites sharing the database never see these rows.
describeOperationBoundaryCrashes("MySQL operation boundary crashes", {
  worker: "operationBoundaryMysqlWorker.mjs",
  open: async () => ({ target: mysqlCertificationUrl(), prefix: `bx_${randomBytes(5).toString("hex")}`, cleanup: async () => undefined }),
})
