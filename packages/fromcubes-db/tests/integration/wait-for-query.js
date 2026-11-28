import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { ManagedPool } = require("../../lib/pool.js");

/**
 * Polls until the server actually answers a query.
 *
 * A log line is not readiness. SQL Server prints "ready for client
 * connections" before it has finished applying the SA password, so a suite that
 * trusts the log intermittently fails with ELOGIN. This waits for the thing we
 * actually depend on.
 */
// Firebird has no FROM-less SELECT; RDB$DATABASE is its one-row table.
const PROBE = { firebird: "SELECT 1 FROM RDB$DATABASE" };

export async function waitForQuery(dialect, config, { attempts = 40, delayMs = 1000 } = {}) {
  let lastError;

  for (let i = 0; i < attempts; i++) {
    const pool = new ManagedPool({ ...config, dialect, retryMinMs: 1, retryMaxMs: 1 });
    try {
      await pool.query(PROBE[dialect] || "SELECT 1", {});
      await pool.close();
      return config;
    } catch (err) {
      lastError = err;
      await pool.close();
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw new Error(`${dialect} did not accept a query after ${attempts} attempts: ${lastError && lastError.message}`);
}
