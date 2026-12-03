import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { runContract } from "./contract.js";
import { imageFor } from "./images.js";
import { waitForQuery } from "./wait-for-query.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");
const { ManagedPool } = require("../../lib/pool.js");

// TimescaleDB is its own product in the dialog; it is PostgreSQL with the
// timescaledb extension loaded, so it runs on the postgres engine and the pg
// driver. The image creates the extension in the database it creates.
let container = null;
let config = null;

const spec = {
  dialect: "timescaledb",
  name: "timescaledb",
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("timescaledb"))
      .withEnvironment({ POSTGRES_USER: "test", POSTGRES_PASSWORD: "test", POSTGRES_DB: "test" })
      .withExposedPorts(5432)
      // Twice: the init run, then the real server after the image's setup.
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .withStartupTimeout(180_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: "test",
      user: "test",
      password: "test",
      poolMax: 5,
    };
    await waitForQuery("timescaledb", config);
    return config;
  },
  async stop() {
    if (container) await container.stop();
    container = null;
    config = null;
  },
  createTable: `CREATE TABLE users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(200) NOT NULL UNIQUE,
      full_name VARCHAR(200),
      age INT
    )`,
  dropTable: "DROP TABLE IF EXISTS users",
  createTypes: `CREATE TABLE misc (
      label VARCHAR(50) PRIMARY KEY,
      t_val TEXT,
      n_val INT,
      dec_val NUMERIC(12,2),
      ts_val TIMESTAMP,
      bin_val BYTEA,
      b_val BOOLEAN
    )`,
  dropTypes: "DROP TABLE IF EXISTS misc",
};

// What only TimescaleDB needs proving: the extension is there, and a
// hypertable is written and read through bound parameters like any table.
// Runs before the contract, which reuses the container and stops it.
describe("timescaledb: a hypertable through the node's query path", () => {
  async function withPool(fn) {
    const pool = new ManagedPool({ ...(await spec.start()), dialect: "timescaledb" });
    try {
      return await fn(pool);
    } finally {
      await pool.close();
    }
  }

  it("has the extension loaded", () =>
    withPool(async (pool) => {
      const { rows } = await pool.query("SELECT extversion AS v FROM pg_extension WHERE extname = :name", {
        name: "timescaledb",
      });
      expect(rows).toHaveLength(1);
      console.info(`timescaledb extension ${rows[0].v}`);
    }));

  it("creates a hypertable, inserts with bound values and buckets them by time", () =>
    withPool(async (pool) => {
      await pool.query("DROP TABLE IF EXISTS ts_readings", {});
      await pool.query(
        "CREATE TABLE ts_readings (time TIMESTAMPTZ NOT NULL, sensor TEXT NOT NULL, reading DOUBLE PRECISION)",
        {},
      );
      try {
        const { rows: made } = await pool.query("SELECT create_hypertable(:table, by_range(:column)) AS h", {
          table: "ts_readings",
          column: "time",
        });
        expect(made).toHaveLength(1);
        const base = Date.parse("2026-12-01T10:00:00.000Z");
        for (let i = 0; i < 6; i++) {
          await pool.query("INSERT INTO ts_readings (time, sensor, reading) VALUES (:time, :sensor, :reading)", {
            time: new Date(base + i * 10 * 60_000),
            sensor: "a",
            reading: i,
          });
        }
        const { rows } = await pool.query(
          `SELECT time_bucket(:width::interval, time) AS bucket, avg(reading) AS avg
           FROM ts_readings WHERE sensor = :sensor GROUP BY bucket ORDER BY bucket`,
          { width: "30 minutes", sensor: "a" },
        );
        expect(rows.map((r) => [r.bucket.toISOString(), r.avg])).toEqual([
          ["2026-12-01T10:00:00.000Z", 1],
          ["2026-12-01T10:30:00.000Z", 4],
        ]);
      } finally {
        await pool.query("DROP TABLE IF EXISTS ts_readings", {});
      }
    }));
});

runContract(spec);
