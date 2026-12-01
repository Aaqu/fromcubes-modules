/**
 * The server each integration suite runs against: the newest release of every
 * product, pinned to a minor version so a run is reproducible. Bump them in
 * images.json and nowhere else (then run tools/build-examples.mjs) — and record the bump in docs/column-types.md, since that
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
 * Checked 2026-12-01:
 *   TimescaleDB 2.32.2 on PostgreSQL 18 (the newest PostgreSQL it is built for)
 */
import { createRequire } from "node:module";

// The list is JSON so plain Node reads it too: tools/build-examples.mjs puts
// the same images in the Quick Start examples' `docker run` lines.
export const DEFAULT_IMAGES = createRequire(import.meta.url)("./images.json");

export function imageFor(product) {
  const override = process.env[`FCDB_IMAGE_${product.toUpperCase()}`];
  return override || DEFAULT_IMAGES[product];
}
