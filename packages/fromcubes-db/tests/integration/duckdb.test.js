import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runContract } from "./contract.js";

// No container: DuckDB runs in this process. A temp directory per run.
const require = createRequire(import.meta.url);
const { ManagedPool } = require("../../lib/pool.js");
const {
  UniqueViolationError,
  NotNullViolationError,
  CheckViolationError,
  ForeignKeyViolationError,
  ConnectionError,
  TimeoutError,
} = require("../../lib/errors.js");

let dir = null;
const workDir = () => (dir ??= mkdtempSync(join(tmpdir(), "fromcubes-duckdb-")));

const spec = {
  dialect: "duckdb",
  async start() {
    return { file: join(workDir(), "contract.duckdb"), poolMax: 5 };
  },
  async stop() {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  },
  // No identity columns without a sequence of their own: a generated UUID key.
  createTable: `CREATE TABLE users (
      id UUID DEFAULT uuid() PRIMARY KEY,
      name VARCHAR NOT NULL UNIQUE,
      full_name VARCHAR,
      age INTEGER
    )`,
  dropTable: "DROP TABLE IF EXISTS users",
  createTypes: `CREATE TABLE misc (
      label VARCHAR PRIMARY KEY,
      t_val VARCHAR,
      n_val INTEGER,
      dec_val DECIMAL(12,2),
      ts_val TIMESTAMP,
      bin_val BLOB,
      b_val BOOLEAN
    )`,
  dropTypes: "DROP TABLE IF EXISTS misc",
};

// What only DuckDB needs proving. Runs before the contract.
describe("duckdb: what the adapter decides", () => {
  async function withPool(fn, extra = {}) {
    const pool = new ManagedPool({ dialect: "duckdb", file: ":memory:", ...extra });
    try {
      return await fn(pool);
    } finally {
      await pool.close();
    }
  }

  it("maps every constraint to its own error type", () =>
    withPool(async (pool) => {
      await pool.query("CREATE TABLE p (id INTEGER PRIMARY KEY)", {});
      await pool.query(
        "CREATE TABLE c (id INTEGER PRIMARY KEY, n INTEGER NOT NULL, k INTEGER CHECK (k > 0), p INTEGER REFERENCES p(id))",
        {},
      );
      const insert = "INSERT INTO c VALUES (:id, :n, :k, :p)";
      await pool.query(insert, { id: 1, n: 1, k: 1, p: null });
      await expect(pool.query(insert, { id: 1, n: 1, k: 1, p: null })).rejects.toBeInstanceOf(UniqueViolationError);
      await expect(pool.query(insert, { id: 2, n: null, k: 1, p: null })).rejects.toBeInstanceOf(NotNullViolationError);
      await expect(pool.query(insert, { id: 3, n: 1, k: -1, p: null })).rejects.toBeInstanceOf(CheckViolationError);
      await expect(pool.query(insert, { id: 4, n: 1, k: 1, p: 99 })).rejects.toBeInstanceOf(ForeignKeyViolationError);
    }));

  it("reads exact numbers exactly, nanoseconds as text, infinity as Infinity, JSON as a value", () =>
    withPool(async (pool) => {
      const { rows } = await pool.query(
        `SELECT 170141183460469231731687303715884105727::HUGEINT AS h, 42::BIGINT AS small,
                '1.10'::DECIMAL(5,2) AS d, '2026-11-28 10:20:30.123456789'::TIMESTAMP_NS AS ns,
                'infinity'::TIMESTAMP AS inf, '-infinity'::DATE AS ninf, '{"a":[1]}'::JSON AS j,
                TIMESTAMPTZ '2026-11-28 12:20:30+02' AS tz, [1, 2]::INTEGER[] AS l, {'a': 1} AS s`,
        {},
      );
      const [r] = rows;
      expect(r.h).toBe("170141183460469231731687303715884105727");
      expect(r.small).toBe(42);
      expect(r.d).toBe(1.1);
      expect(r.ns).toBe("2026-11-28T10:20:30.123456789Z");
      expect(r.inf).toBe(Infinity);
      expect(r.ninf).toBe(-Infinity);
      expect(r.j).toEqual({ a: [1] });
      expect(r.tz.toISOString()).toBe("2026-11-28T10:20:30.000Z");
      expect(r.l).toEqual([1, 2]);
      expect(r.s).toEqual({ a: 1 });
    }));

  it("binds a number into DECIMAL as its digits, not through a double", () =>
    withPool(async (pool) => {
      const { rows } = await pool.query("SELECT CAST(:v::DECIMAL(38,20) AS VARCHAR) AS v", { v: 0.1 });
      expect(rows[0].v).toBe("0.10000000000000000000");
    }));

  it("refuses a value DuckDB cannot cast, instead of storing something else", () =>
    withPool(async (pool) => {
      await pool.query("CREATE TABLE n (a TINYINT)", {});
      await expect(pool.query("INSERT INTO n VALUES (:v)", { v: 300 })).rejects.toThrow(/out of range/);
    }));

  it("interrupts a statement past the connection's query timeout", () =>
    withPool(
      async (pool) => {
        await expect(
          pool.query("SELECT count(*) FROM range(10000000000) a, range(1000) b", {}, { timeoutMs: 60_000 }),
        ).rejects.toBeInstanceOf(TimeoutError);
        // The connection is usable afterwards.
        const { rows } = await pool.query("SELECT 1 AS one", {});
        expect(rows[0].one).toBe(1);
      },
      { queryTimeoutMs: 300 },
    ));

  it("shares one instance per file between pools, and refuses a read-only pool on a file open for writing", async () => {
    const file = join(workDir(), "shared.duckdb");
    const a = new ManagedPool({ dialect: "duckdb", file });
    const b = new ManagedPool({ dialect: "duckdb", file });
    const ro = new ManagedPool({ dialect: "duckdb", file, readOnly: true });
    try {
      await a.query("CREATE TABLE s (v INTEGER)", {});
      await a.query("INSERT INTO s VALUES (:v)", { v: 1 });
      const { rows } = await b.query("SELECT v FROM s", {});
      expect(rows).toEqual([{ v: 1 }]);
      await expect(ro.query("SELECT v FROM s", {})).rejects.toBeInstanceOf(ConnectionError);
    } finally {
      await Promise.all([a.close(), b.close(), ro.close()]);
    }
    // Closed by the last pool: a read-only pool opens it now.
    const later = new ManagedPool({ dialect: "duckdb", file, readOnly: true });
    try {
      const { rows } = await later.query("SELECT v FROM s", {});
      expect(rows).toEqual([{ v: 1 }]);
      await expect(later.query("INSERT INTO s VALUES (2)", {})).rejects.toThrow(/read-only/i);
    } finally {
      await later.close();
    }
  });
});

runContract(spec);
