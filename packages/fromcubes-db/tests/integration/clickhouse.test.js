import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { runContract } from "./contract.js";
import { waitForQuery } from "./wait-for-query.js";
import { imageFor } from "./images.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");
const { ManagedPool } = require("../../lib/pool.js");
const { ParameterError, NotNullViolationError, CheckViolationError } = require("../../lib/errors.js");

let container = null;
let config = null;

const spec = {
  dialect: "clickhouse",
  // What ClickHouse does not have, by design (docs/column-types.md): pinned in
  // the contract as the behaviour it is, not skipped.
  noUniqueConstraints: true,
  noChangeCount: true,
  noBinary: true,
  deleteNeedsWhere: true,
  // A number past the type wraps (Int8 128 is stored as -128, UInt64 2^64 as
  // 0) and a Date or DateTime past its range is clamped to the end — silently
  // (measured, 26.11). The declared type's range check is what refuses them.
  // A negative into an unsigned type is refused ("must not contain '-'").
  wrapsOutOfRange: [
    "Int8",
    "Int16",
    "Int32",
    "Int64",
    "Int128",
    "Int256",
    "UInt8:max",
    "UInt16:max",
    "UInt32:max",
    "UInt64:max",
    "UInt128:max",
    "UInt256:max",
    "Date",
    "DateTime",
    // IntervalX is an Int64 count and wraps as one.
    ...[
      "Nanosecond",
      "Microsecond",
      "Millisecond",
      "Second",
      "Minute",
      "Hour",
      "Day",
      "Week",
      "Month",
      "Quarter",
      "Year",
    ].map((unit) => `Interval${unit}`),
  ],
  // Date32 and DateTime64 store 1899-12-31 and 2300-01-01 as sent, past the
  // documented 1900 … 2299; the catalogue keeps to the documented range.
  acceptsBeyond: ["Date32:min", "Date32:max", "DateTime64:min", "DateTime64:max"],
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("clickhouse"))
      .withEnvironment({
        CLICKHOUSE_USER: "test",
        CLICKHOUSE_PASSWORD: "test",
        CLICKHOUSE_DB: "test",
        CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT: "1",
      })
      .withExposedPorts(8123)
      .withWaitStrategy(Wait.forListeningPorts())
      .withStartupTimeout(180_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(8123),
      database: "test",
      user: "test",
      password: "test",
      poolMax: 5,
      // The suite's own CREATE TABLEs name no engine; these give them one.
      // Test-only: a flow writes its ENGINE clause itself.
      options: {
        clickhouse_settings: { default_table_engine: "Memory" },
      },
    };
    await waitForQuery("clickhouse", config);
    return config;
  },
  async stop() {
    if (container) await container.stop();
    container = null;
    config = null;
  },
  // No auto-increment; a lightweight UPDATE needs the block columns.
  createTable: `CREATE TABLE users (
      id UInt64 DEFAULT generateSnowflakeID(),
      name String,
      full_name Nullable(String),
      age Nullable(Int32)
    ) ENGINE = MergeTree ORDER BY id
    SETTINGS enable_block_number_column = 1, enable_block_offset_column = 1`,
  dropTable: "DROP TABLE users",
  createTypes: `CREATE TABLE misc (
      label String,
      t_val String,
      n_val Int32,
      dec_val Decimal(12,2),
      ts_val DateTime64(3),
      bin_val String,
      b_val Bool
    ) ENGINE = MergeTree ORDER BY label`,
  dropTypes: "DROP TABLE misc",
};

// What only ClickHouse needs proving. Runs before the contract, which reuses
// the container and stops it at the end.
describe("clickhouse: what the adapter decides", () => {
  async function withPool(fn) {
    const pool = new ManagedPool({ ...(await spec.start()), dialect: "clickhouse" });
    try {
      return await fn(pool);
    } finally {
      await pool.close();
    }
  }

  it("refuses NULL into a column that is not Nullable, instead of storing 0", () =>
    withPool(async (pool) => {
      await pool.query("CREATE TABLE ch_nn (a Int32) ENGINE = Memory", {});
      try {
        await expect(pool.query("INSERT INTO ch_nn (a) VALUES (:a)", { a: null })).rejects.toBeInstanceOf(
          NotNullViolationError,
        );
      } finally {
        await pool.query("DROP TABLE ch_nn", {});
      }
    }));

  it("maps a CHECK constraint", () =>
    withPool(async (pool) => {
      await pool.query("CREATE TABLE ch_ck (a Int32, CONSTRAINT pos CHECK a > 0) ENGINE = Memory", {});
      try {
        await expect(pool.query("INSERT INTO ch_ck (a) VALUES (:a)", { a: -1 })).rejects.toBeInstanceOf(
          CheckViolationError,
        );
      } finally {
        await pool.query("DROP TABLE ch_ck", {});
      }
    }));

  it("refuses bytes that are not UTF-8 rather than corrupting them", () =>
    withPool(async (pool) => {
      await expect(pool.query("SELECT :b AS b", { b: Buffer.from([0xff, 0x00]) })).rejects.toBeInstanceOf(
        ParameterError,
      );
    }));

  it("reads wide integers and decimals exactly, floats' nan as NaN, DateTime as an instant", () =>
    withPool(async (pool) => {
      const { rows } = await pool.query(
        `SELECT toUInt256('115792089237316195423570985008687907853269984665640564039457584007913129639935') AS u,
                toInt64(42) AS small, toDecimal128('1.10', 2) AS d, nan AS f,
                toDateTime('2026-11-28 10:20:30', 'Europe/Warsaw') AS t,
                toDateTime64('2026-11-28 10:20:30.123456', 6) AS t6, toDate('2026-11-28') AS day`,
        {},
      );
      const [r] = rows;
      expect(r.u).toBe("115792089237316195423570985008687907853269984665640564039457584007913129639935");
      expect(r.small).toBe(42);
      expect(r.d).toBe("1.10"); // the column's scale, trailing zero kept
      expect(Number.isNaN(r.f)).toBe(true);
      expect(r.t.toISOString()).toBe("2026-11-28T09:20:30.000Z");
      expect(r.t6).toBe("2026-11-28T10:20:30.123456Z");
      expect(r.day.toISOString()).toBe("2026-11-28T00:00:00.000Z");
    }));

  it("binds a value with quotes, backslashes and a newline as that value", () =>
    withPool(async (pool) => {
      const tricky = "a'b\\c\nd\t{p1:String}";
      const { rows } = await pool.query("SELECT :v AS v", { v: tricky });
      expect(rows[0].v).toBe(tricky);
    }));
});

runContract(spec);
