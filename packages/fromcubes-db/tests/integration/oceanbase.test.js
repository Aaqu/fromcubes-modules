import { createRequire } from "node:module";
import { runContract } from "./contract.js";
import { imageFor } from "./images.js";
import { waitForQuery } from "./wait-for-query.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");

// OceanBase Community Edition is its own product in the dialog; it runs in
// MySQL mode only, so it runs on the mysql engine and the mysql2 driver.
// MODE=slim is the image's smallest deployment (~3.5 GB of RAM; `mini` asks for
// 6 GB free). The user is `root@<tenant>`, the tenant `test`.
let container = null;
let config = null;

runContract({
  dialect: "oceanbase",
  name: "oceanbase",
  reportsInsertId: true,
  // Years 0..999 are stored although the documented range starts at 1000.
  acceptsBeyond: ["date:min", "datetime:min", "timestamp:min"],
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("oceanbase"))
      .withEnvironment({ MODE: "slim", OB_TENANT_PASSWORD: "test" })
      .withExposedPorts(2881)
      .withWaitStrategy(Wait.forLogMessage(/boot success!/))
      .withStartupTimeout(480_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(2881),
      database: "test",
      user: "root@test",
      password: "test",
      poolMax: 5,
    };
    await waitForQuery("oceanbase", config);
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
