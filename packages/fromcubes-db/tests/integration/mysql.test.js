import { createRequire } from "node:module";
import { runContract } from "./contract.js";
import { imageFor } from "./images.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");

let container = null;
let config = null;

runContract({
  // The HELP tables that list the types are readable by root only.
  inventoryLogin: { user: "root", password: "root" },
  dialect: "mysql",
  reportsInsertId: true,
  // Years 0..999 are taken although the manual's range starts at 1000.
  acceptsBeyond: ["date:min", "datetime:min"],
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("mysql"))
      .withEnvironment({
        MYSQL_ROOT_PASSWORD: "root",
        MYSQL_DATABASE: "test",
        MYSQL_USER: "test",
        MYSQL_PASSWORD: "test",
      })
      .withExposedPorts(3306)
      // The entrypoint runs a temporary server for initialisation which also
      // logs "ready for connections", then shuts it down. Only the real server
      // listens on 3306, so that is what we wait for.
      .withWaitStrategy(Wait.forLogMessage(/ready for connections.*port: 3306/))
      .withStartupTimeout(180_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(3306),
      database: "test",
      user: "test",
      password: "test",
      poolMax: 5,
      // MySQL 8+ authenticates with caching_sha2_password, which needs TLS or
      // the server's RSA key; mysql2 >= 3.26 refuses to fetch the key in clear.
      // The image generates a self-signed certificate, so TLS without checking it.
      options: { ssl: { rejectUnauthorized: false } },
    };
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
