import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { runContract } from "./contract.js";
import { imageFor } from "./images.js";
import { waitForQuery } from "./wait-for-query.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");
const { Client } = require("pg");
const { ManagedPool } = require("../../lib/pool.js");
const { ParameterError } = require("../../lib/errors.js");
const { bindParam } = require("../../lib/params.js");

// CrateDB speaks PostgreSQL's wire protocol, so it rides on the postgres engine
// and the pg driver — but it is its own database: own types, no transactions,
// and a write is visible to the next statement only after a refresh.
let container = null;
let config = null;

const spec = {
  dialect: "cratedb",
  name: "cratedb",
  // Measured on 6.5: no UNIQUE constraint (only PRIMARY KEY), no binary type,
  // and BIGINT stops one short of int64's top.
  noUniqueConstraints: true,
  noBinary: true,
  bigintMax: "9223372036854775806",
  refreshAfterWrite: true,
  // TIMESTAMP WITH TIME ZONE takes year 0 too (measured); the catalogue keeps
  // to the years both timestamp types take.
  acceptsBeyond: ["timestamp with time zone:min"],
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("cratedb"))
      .withCommand(["-Cdiscovery.type=single-node"])
      .withEnvironment({ CRATE_HEAP_SIZE: "1g" })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forListeningPorts())
      .withStartupTimeout(180_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: "doc",
      user: "crate",
      password: "",
      poolMax: 5,
    };
    await waitForQuery("cratedb", config);
    return config;
  },
  async stop() {
    if (container) await container.stop();
    container = null;
    config = null;
  },
  // No SERIAL: the key is a generated text id.
  createTable: `CREATE TABLE users (
      id TEXT DEFAULT gen_random_text_uuid() PRIMARY KEY,
      name VARCHAR(200) NOT NULL,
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
      bin_val TEXT,
      b_val BOOLEAN
    )`,
  dropTypes: "DROP TABLE IF EXISTS misc",
};

// What only CrateDB needs proving. Runs before the contract, which reuses the
// container and stops it.
describe("cratedb: what it does differently", () => {
  async function withPool(fn) {
    const pool = new ManagedPool({ ...(await spec.start()), dialect: "cratedb" });
    try {
      return await fn(pool);
    } finally {
      await pool.close();
    }
  }

  it("shows a write to the next read only after REFRESH TABLE", () =>
    withPool(async (pool) => {
      await pool.query("DROP TABLE IF EXISTS cr_seen", {});
      // A refresh interval long enough that the read below lands before it.
      await pool.query("CREATE TABLE cr_seen (id INT PRIMARY KEY, note TEXT) WITH (refresh_interval = 60000)", {});
      try {
        await pool.query("INSERT INTO cr_seen (id, note) VALUES (:id, :note)", { id: 1, note: "a" });
        const before = await pool.query("SELECT count(*) AS n FROM cr_seen", {});
        expect(Number(before.rows[0].n)).toBe(0);
        await pool.query("REFRESH TABLE cr_seen", {});
        const after = await pool.query("SELECT note FROM cr_seen WHERE id = :id", { id: 1 });
        expect(after.rows).toEqual([{ note: "a" }]);
      } finally {
        await pool.query("DROP TABLE IF EXISTS cr_seen", {});
      }
    }));

  it("returns RETURNING rows like PostgreSQL", () =>
    withPool(async (pool) => {
      await pool.query("DROP TABLE IF EXISTS cr_ret", {});
      await pool.query("CREATE TABLE cr_ret (id TEXT DEFAULT gen_random_text_uuid() PRIMARY KEY, n INT)", {});
      try {
        const { rows } = await pool.query("INSERT INTO cr_ret (n) VALUES (:n) RETURNING id, n", { n: 7 });
        expect(rows).toHaveLength(1);
        expect(rows[0].n).toBe(7);
        expect(typeof rows[0].id).toBe("string");
      } finally {
        await pool.query("DROP TABLE IF EXISTS cr_ret", {});
      }
    }));

  it("has no ROLLBACK, which is why the pool refuses transaction control there", async () => {
    await spec.start();
    // The server's own answer, asked without the pool's check.
    const client = new Client({ host: config.host, port: config.port, user: config.user, database: config.database });
    await client.connect();
    try {
      await client.query("BEGIN");
      await expect(client.query("ROLLBACK")).rejects.toThrow();
    } finally {
      await client.end();
    }
    await withPool(async (pool) => {
      await expect(pool.query("ROLLBACK", {})).rejects.toBeInstanceOf(ParameterError);
      await expect(pool.query("BEGIN", {})).rejects.toThrow(/Transactions not supported/);
    });
  });

  it("binds an object, an array and a float_vector", () =>
    withPool(async (pool) => {
      await pool.query("DROP TABLE IF EXISTS cr_obj", {});
      await pool.query("CREATE TABLE cr_obj (id INT PRIMARY KEY, o OBJECT, a ARRAY(INTEGER), v FLOAT_VECTOR(3))", {});
      try {
        await pool.query("INSERT INTO cr_obj (id, o, a, v) VALUES (:id, :o, :a, :v)", {
          id: 1,
          o: bindParam("o", { k: "x", n: 2 }, "object", "cratedb"),
          a: [1, 2, 3],
          v: bindParam("v", [1, 2.5, -3], "float_vector(3)", "cratedb"),
        });
        await pool.query("REFRESH TABLE cr_obj", {});
        const { rows } = await pool.query("SELECT o, a, v, o['k'] AS k FROM cr_obj", {});
        expect(rows).toEqual([{ o: { k: "x", n: 2 }, a: [1, 2, 3], v: [1, 2.5, -3], k: "x" }]);
      } finally {
        await pool.query("DROP TABLE IF EXISTS cr_obj", {});
      }
    }));
});

runContract(spec);
