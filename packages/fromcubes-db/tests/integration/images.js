/**
 * The server each integration suite runs against: the newest release of every
 * product, pinned to a minor version so a run is reproducible. Bump them here
 * and nowhere else — and record the bump in docs/column-types.md, since that
 * is the version the type catalogue was checked against.
 *
 * Any of them can be pointed elsewhere for one run, e.g. an LTS line:
 *   FCDB_IMAGE_MYSQL=mysql:8.4 npm run test:integration
 * which is how .github/workflows/db-integration.yml runs the older lines.
 *
 * Checked 2026-11-28:
 *   PostgreSQL 19.0 · CockroachDB 26.4 · MySQL 26.10 (innovation; 9.7 is LTS)
 *   MariaDB 13.1 (stable; 12.3 is LTS) · SQL Server 2025 · Oracle AI Database
 *   26ai Free (gvenzl/oracle-free 23.26.4 — Oracle kept 23 in the version)
 *   TiDB 8.5.8 (LTS; 9.0 is still beta) · YugabyteDB 2026.1.3.1 (STS; 2025.2 is LTS)
 *   Firebird 5.0.3 (4.0 still maintained) · ClickHouse 26.11 (26.8, 26.3, 25.8 LTS)
 */
const DEFAULTS = {
  postgres: "postgres:19.0-alpine",
  cockroachdb: "cockroachdb/cockroach:v26.4.1",
  mysql: "mysql:26.10",
  mariadb: "mariadb:13.1",
  tidb: "pingcap/tidb:v8.5.8",
  yugabytedb: "yugabytedb/yugabyte:2026.1.3.1-b6",
  mssql: "mcr.microsoft.com/mssql/server:2025-latest",
  oracle: "gvenzl/oracle-free:23.26.4-slim-faststart",
  firebird: "firebirdsql/firebird:5.0.3",
  clickhouse: "clickhouse/clickhouse-server:26.11",
};

export function imageFor(product) {
  const override = process.env[`FCDB_IMAGE_${product.toUpperCase()}`];
  return override || DEFAULTS[product];
}
