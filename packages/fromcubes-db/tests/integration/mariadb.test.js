import { createRequire } from "node:module";
import { runContract } from "./contract.js";
import { imageFor } from "./images.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");

// MariaDB is its own product in the dialog; today it rides on the mysql engine
// and the mysql2 driver. This suite is what proves that rather than assuming it,
// and what would catch the day the two have to part company.
let container = null;
let config = null;

runContract({
  // The HELP tables that list the types are readable by root only.
  inventoryLogin: { user: "root", password: "root" },
  dialect: "mariadb",
  name: "mariadb",
  reportsInsertId: true,
  // Years 0..999 and past 9999 are taken although the manual's range is
  // 1000..9999; the catalogue keeps to the manual.
  acceptsBeyond: ["date:min", "date:max", "datetime:min", "datetime:max"],
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("mariadb"))
      .withEnvironment({
        MARIADB_ROOT_PASSWORD: "root",
        MARIADB_DATABASE: "test",
        MARIADB_USER: "test",
        MARIADB_PASSWORD: "test",
      })
      .withExposedPorts(3306)
      // MariaDB splits "ready for connections." and the port across two lines,
      // where MySQL keeps them on one. The init server reports port: 0, so the
      // Version line naming 3306 is the real one.
      .withWaitStrategy(Wait.forLogMessage(/Version:.*port: 3306/))
      .withStartupTimeout(180_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(3306),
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
