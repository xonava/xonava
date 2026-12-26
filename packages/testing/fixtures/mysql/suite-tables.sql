-- Tables of the test suites. The framework does not ship them; no store of @xonava/adapters uses them.
CREATE TABLE IF NOT EXISTS `records` (
  `id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `tenant_id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  `name` varchar(255) NOT NULL,
  `version` bigint NOT NULL DEFAULT '1',
  `value` json NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
