import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { runContract } from "./contract.js";
import { imageFor } from "./images.js";
import { waitForQuery } from "./wait-for-query.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");
const { ManagedPool } = require("../../lib/pool.js");

// Vitess is its own product in the dialog; vtgate speaks MySQL's protocol, so
// it runs on the mysql engine and the mysql2 driver. vttestserver starts a
// whole cluster in one container (vtcombo + MySQL) with one unsharded
// keyspace, `test`. Its MySQL port is PORT + 3. Published for amd64 only.
const PORT = 33574;
const MYSQL_PORT = PORT + 3;
let container = null;
let config = null;

const spec = {
  dialect: "vitess",
  name: "vitess",
  reportsInsertId: true,
  // The HELP tables of the MySQL behind vtgate; vttestserver's root has no password.
  inventoryLogin: { user: "root", password: "" },
  // MySQL behind it: years 0..999 are taken although the manual starts at 1000.
  acceptsBeyond: ["date:min", "datetime:min"],
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("vitess"))
      .withPlatform("linux/amd64")
      .withEnvironment({
        PORT: String(PORT),
        KEYSPACES: "test",
        NUM_SHARDS: "1",
        MYSQL_BIND_HOST: "0.0.0.0",
      })
      .withExposedPorts(MYSQL_PORT)
      .withWaitStrategy(Wait.forListeningPorts())
      .withStartupTimeout(300_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(MYSQL_PORT),
      database: "test",
      user: "root",
      password: "",
      poolMax: 5,
    };
    await waitForQuery("vitess", config, { attempts: 120 });
    return config;
  },
  async stop() {
    if (container) await container.stop();
    container = null;
    config = null;
  },
  createTable: `CREATE TABLE users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(190) NOT NULL UNIQUE,
      full_name VARCHAR(200),
      age INT
    ) CHARACTER SET utf8mb4`,
  dropTable: "DROP TABLE IF EXISTS users",
  createTypes: `CREATE TABLE misc (
      label VARCHAR(50) PRIMARY KEY,
      t_val TEXT,
      n_val INT,
      dec_val DECIMAL(12,2),
      ts_val DATETIME(3),
      bin_val BLOB,
      b_val TINYINT(1)
    ) CHARACTER SET utf8mb4`,
  dropTypes: "DROP TABLE IF EXISTS misc",
};

// The reason given for refusing result sets and output parameters, measured.
// Runs before the contract, which reuses the container and stops it.
describe("vitess: what the capability table says", () => {
  it("cannot prepare CALL, the only way this node runs a statement", async () => {
    const pool = new ManagedPool({ ...(await spec.start()), dialect: "vitess" });
    const mysql = require("mysql2/promise");
    const raw = await mysql.createConnection({ ...config, multipleStatements: false });
    try {
      await raw.query("DROP PROCEDURE IF EXISTS fcdb_vt");
      await raw.query("CREATE PROCEDURE fcdb_vt(IN p INT) BEGIN SELECT p AS a; END");
      await expect(pool.query("CALL fcdb_vt(:p)", { p: 7 })).rejects.toThrow(/unrecognized prepare statement/);
    } finally {
      await raw.query("DROP PROCEDURE IF EXISTS fcdb_vt").catch(() => {});
      await raw.end();
      await pool.close();
    }
  });
});

runContract(spec);
