import { createRequire } from "node:module";
import { runContract } from "./contract.js";
import { imageFor } from "./images.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");

let container = null;
let config = null;

runContract({
  dialect: "postgres",
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("postgres"))
      .withEnvironment({ POSTGRES_USER: "test", POSTGRES_PASSWORD: "test", POSTGRES_DB: "test" })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: "test",
      user: "test",
      password: "test",
      poolMax: 5,
    };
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
