import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runContract } from "./contract.js";

// No container: SQLite is a file. A temp directory per run keeps it isolated.
let dir = null;

runContract({
  dialect: "sqlite",
  reportsInsertId: true,
  async start() {
    if (!dir) dir = mkdtempSync(join(tmpdir(), "fromcubes-sqlite-"));
    return { file: join(dir, "contract.db"), busyTimeoutMs: 2000 };
  },
  async stop() {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  },
  createTable: `CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      full_name TEXT,
      age INTEGER
    )`,
  dropTable: "DROP TABLE IF EXISTS users",
  createTypes: `CREATE TABLE misc (
      label TEXT PRIMARY KEY,
      t_val TEXT,
      n_val INTEGER,
      dec_val REAL,
      ts_val TEXT,
      bin_val BLOB,
      b_val INTEGER
    )`,
  dropTypes: "DROP TABLE IF EXISTS misc",
});

// SQLite-only: node:sqlite returns null-prototype rows, which would behave
// differently from every other dialect once a flow touches them.
import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require2 = createRequire(import.meta.url);
const { ManagedPool } = require2("../../lib/pool.js");

describe("sqlite rows", () => {
  it("are ordinary objects, like every other driver returns", async () => {
    const pool = new ManagedPool({ dialect: "sqlite", file: ":memory:" });
    await pool.query("CREATE TABLE t (a INTEGER, b TEXT)", {});
    await pool.query("INSERT INTO t (a, b) VALUES (:a, :b)", { a: 1, b: "x" });

    const { rows } = await pool.query("SELECT a, b FROM t", {});
    expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(rows[0], "a")).toBe(true);
    expect(rows[0]).toEqual({ a: 1, b: "x" });

    await pool.close();
  });

  it("stores booleans and dates SQLite cannot bind directly", async () => {
    const pool = new ManagedPool({ dialect: "sqlite", file: ":memory:" });
    await pool.query("CREATE TABLE t (flag INTEGER, at TEXT)", {});
    const when = new Date("2026-08-04T10:00:00.000Z");
    await pool.query("INSERT INTO t (flag, at) VALUES (:flag, :at)", { flag: true, at: when });

    const { rows } = await pool.query("SELECT flag, at FROM t", {});
    expect(rows[0].flag).toBe(1);
    expect(rows[0].at).toBe(when.toISOString());

    await pool.close();
  });
});
