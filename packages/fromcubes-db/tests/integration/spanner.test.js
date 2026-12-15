import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { runContract } from "./contract.js";
import { waitForQuery } from "./wait-for-query.js";
import { imageFor } from "./images.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");
const { ManagedPool } = require("../../lib/pool.js");
const {
  ParameterError,
  NotNullViolationError,
  CheckViolationError,
  ForeignKeyViolationError,
  UniqueViolationError,
} = require("../../lib/errors.js");

/*
 * Google's Cloud Spanner emulator: no account, no key, no network beyond the
 * container. It starts empty; the adapter creates the instance and the
 * database there on first connect (only ever on an emulator).
 */
const PROJECT = "fromcubes-test";

let container = null;
let config = null;

const spec = {
  dialect: "spanner",
  // DELETE without WHERE is a syntax error in GoogleSQL.
  deleteNeedsWhere: true,
  // Every table needs a primary key; the suite's one-row tables get an empty one.
  tableOptions: " PRIMARY KEY ()",
  // The Quick Start's connection, pointed at this container.
  liveFields: (c) => ({ spannerEmulatorHost: c.emulatorHost }),
  // A NULL has to carry a type (the emulator refuses an untyped one); an
  // undeclared null is a STRING, so the INT64 column needs the declaration.
  nullNeedsType: "int64",
  // Spanner converts no parameter type into FLOAT32 and none but INT64 into
  // FLOAT64; an undeclared null is a STRING. Declaring the type is the way.
  plainRefused: (name, value) => value === null || name === "float32",
  // No implicit FLOAT64 → NUMERIC: an undeclared 1234.56 is a FLOAT64.
  decimalNeedsType: "numeric",
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("spanner"))
      .withExposedPorts(9010)
      // The image has no shell, so testcontainers cannot probe its ports from inside.
      .withWaitStrategy(Wait.forLogMessage(/gRPC server listening/))
      .withStartupTimeout(180_000)
      .start();
    const emulatorHost = `${container.getHost()}:${container.getMappedPort(9010)}`;
    config = { projectId: PROJECT, instance: "test", database: "test", emulatorHost, poolMax: 5 };
    await waitForQuery("spanner", config);
    return config;
  },
  async stop() {
    if (container) await container.stop();
    container = null;
    config = null;
  },
  // No auto-increment without a sequence; the name is the key, so a second
  // row with the same name is the unique violation the contract expects.
  createTable: `CREATE TABLE users (
      name STRING(MAX) NOT NULL,
      id STRING(36) DEFAULT (GENERATE_UUID()),
      full_name STRING(MAX),
      age INT64
    ) PRIMARY KEY (name)`,
  dropTable: "DROP TABLE users",
  createTypes: `CREATE TABLE misc (
      label STRING(MAX) NOT NULL,
      t_val STRING(MAX),
      n_val INT64,
      dec_val NUMERIC,
      ts_val TIMESTAMP,
      bin_val BYTES(MAX),
      b_val BOOL
    ) PRIMARY KEY (label)`,
  dropTypes: "DROP TABLE misc",
};

// What only Spanner needs proving. Runs before the contract.
describe("spanner: what the adapter decides", () => {
  async function withPool(fn) {
    const pool = new ManagedPool({ dialect: "spanner", ...(await spec.start()) });
    try {
      return await fn(pool);
    } finally {
      await pool.close();
    }
  }

  it("maps every constraint to its own error type", () =>
    withPool(async (pool) => {
      await pool.query("CREATE TABLE p (id INT64 NOT NULL) PRIMARY KEY (id)", {});
      await pool.query(
        `CREATE TABLE ch (id INT64 NOT NULL, n INT64 NOT NULL, k INT64, p INT64, u STRING(10),
          CONSTRAINT k_positive CHECK (k > 0), CONSTRAINT to_p FOREIGN KEY (p) REFERENCES p (id)) PRIMARY KEY (id)`,
        {},
      );
      await pool.query("CREATE UNIQUE NULL_FILTERED INDEX ch_u ON ch (u)", {});
      try {
        await pool.query("INSERT INTO ch (id, n, k, u) VALUES (1, 1, 1, 'x')", {});
        await expect(pool.query("INSERT INTO ch (id, n) VALUES (1, 1)", {})).rejects.toBeInstanceOf(
          UniqueViolationError,
        );
        await expect(pool.query("INSERT INTO ch (id, n, u) VALUES (2, 1, 'x')", {})).rejects.toBeInstanceOf(
          UniqueViolationError,
        );
        await expect(pool.query("INSERT INTO ch (id, n) VALUES (3, NULL)", {})).rejects.toBeInstanceOf(
          NotNullViolationError,
        );
        await expect(pool.query("INSERT INTO ch (id, n, k) VALUES (4, 1, -1)", {})).rejects.toBeInstanceOf(
          CheckViolationError,
        );
        await expect(pool.query("INSERT INTO ch (id, n, p) VALUES (5, 1, 99)", {})).rejects.toBeInstanceOf(
          ForeignKeyViolationError,
        );
      } finally {
        await pool.query("DROP INDEX ch_u", {}).catch(() => {});
        await pool.query("DROP TABLE ch", {}).catch(() => {});
        await pool.query("DROP TABLE p", {}).catch(() => {});
      }
    }));

  it("runs DML in a read-write transaction and hands THEN RETURN rows back", () =>
    withPool(async (pool) => {
      await pool.query("CREATE TABLE r (id INT64 NOT NULL, v STRING(MAX)) PRIMARY KEY (id)", {});
      try {
        const inserted = await pool.query("INSERT INTO r (id, v) VALUES (:id, :v) THEN RETURN id, v", {
          id: 9007199254740993n,
          v: "a",
        });
        expect(inserted.rows).toEqual([{ id: "9007199254740993", v: "a" }]);
        expect(inserted.rowCount).toBe(1);
        const updated = await pool.query("UPDATE r SET v = :v WHERE TRUE", { v: "b" });
        expect(updated).toMatchObject({ rows: [], rowCount: 1 });
      } finally {
        await pool.query("DROP TABLE r", {});
      }
    }));

  it("reads a TIMESTAMP past milliseconds as text with all nine digits, a DATE as UTC midnight", () =>
    withPool(async (pool) => {
      const { rows } = await pool.query(
        `SELECT TIMESTAMP '2026-11-28 10:20:30.123456789+00' AS ns, TIMESTAMP '2026-11-28 10:20:30.5+00' AS ms,
                DATE '0001-01-01' AS first, [1, 2] AS list,
                ARRAY(SELECT AS STRUCT 1 AS a, 'x' AS b) AS s`,
        {},
      );
      expect(rows[0].ns).toBe("2026-11-28T10:20:30.123456789Z");
      expect(rows[0].ms).toEqual(new Date("2026-11-28T10:20:30.500Z"));
      expect(rows[0].first.toISOString()).toBe("0001-01-01T00:00:00.000Z");
      expect(rows[0].list).toEqual([1, 2]);
      // A struct can only come back inside an array.
      expect(rows[0].s).toEqual([{ a: 1, b: "x" }]);
    }));

  it("takes no parameters in a schema statement", () =>
    withPool(async (pool) => {
      await expect(
        pool.query("CREATE TABLE x (id INT64 DEFAULT (:d)) PRIMARY KEY (id)", { d: 1 }),
      ).rejects.toBeInstanceOf(ParameterError);
    }));

  it("creates a missing instance and database on the emulator, and only there", async () => {
    const pool = new ManagedPool({ dialect: "spanner", ...(await spec.start()), instance: "fresh", database: "fresh" });
    try {
      const { rows } = await pool.query("SELECT 1 AS one", {});
      expect(rows).toEqual([{ one: 1 }]);
    } finally {
      await pool.close();
    }
  });
});

runContract(spec);
