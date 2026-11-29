import { createRequire } from "node:module";
import { runContract } from "./contract.js";
import { imageFor } from "./images.js";
import { waitForQuery } from "./wait-for-query.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");

// YugabyteDB is its own product in the dialog; its YSQL layer is PostgreSQL's,
// so it runs on the postgres engine and the pg driver. One node, in the
// foreground, which is how the image is meant to be run for development.
let container = null;
let config = null;

runContract({
  dialect: "yugabytedb",
  name: "yugabytedb",
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("yugabytedb"))
      .withCommand(["bin/yugabyted", "start", "--background=false"])
      .withExposedPorts(5433)
      .withWaitStrategy(Wait.forListeningPorts())
      .withStartupTimeout(300_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(5433),
      database: "yugabyte",
      user: "yugabyte",
      password: "yugabyte",
      poolMax: 5,
    };
    // The port opens well before YSQL takes logins.
    await waitForQuery("yugabytedb", config);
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
});
