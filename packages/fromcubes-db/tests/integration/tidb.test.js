import { createRequire } from "node:module";
import { runContract } from "./contract.js";
import { imageFor } from "./images.js";
import { waitForQuery } from "./wait-for-query.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");

// TiDB is its own product in the dialog; it speaks MySQL's protocol, so it
// runs on the mysql engine and the mysql2 driver. The image starts a single
// node with its embedded storage (unistore) — enough for the contract.
let container = null;
let config = null;

runContract({
  dialect: "tidb",
  name: "tidb",
  inventoryLogin: { user: "root", password: "" },
  reportsInsertId: true,
  // Like MySQL, years 0..999 are taken although the documented range starts at 1000.
  acceptsBeyond: ["date:min", "datetime:min"],
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("tidb"))
      .withExposedPorts(4000)
      .withWaitStrategy(Wait.forListeningPorts())
      .withStartupTimeout(180_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(4000),
      database: "test",
      user: "root",
      password: "",
      poolMax: 5,
    };
    await waitForQuery("tidb", config);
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
});
