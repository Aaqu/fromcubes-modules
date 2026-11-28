import { createRequire } from "node:module";
import { runContract } from "./contract.js";
import { imageFor } from "./images.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");

// CockroachDB is its own product in the dialog; today it rides on the postgres
// engine and the pg driver. Proven here rather than assumed, and this is what
// would catch the day the two have to part company.
let container = null;
let config = null;

runContract({
  dialect: "cockroachdb",
  // INT2 and INT4 wrap a bound value that does not fit (40000 -> -25536)
  // instead of refusing it — measured on v26.4.1.
  wrapsOutOfRange: ["int2", "int4"],
  name: "cockroachdb",
  // The only product whose reference gives no maximum for STRING(n) or
  // DECIMAL(p) — see docs/column-types.md. The contract measures them instead.
  measureUndocumentedLimits: true,
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("cockroachdb"))
      .withCommand(["start-single-node", "--insecure", "--accept-sql-without-tls"])
      .withExposedPorts(26257)
      // The banner pads with spaces ("nodeID:      1"); this line is logged once
      // the entrypoint has finished, which is what readiness actually means.
      .withWaitStrategy(Wait.forLogMessage(/end running init files/))
      .withStartupTimeout(180_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(26257),
      database: "defaultdb",
      user: "root",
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
      dec_val DECIMAL(12,2),
      ts_val TIMESTAMP,
      bin_val BYTES,
      b_val BOOL
    )`,
  dropTypes: "DROP TABLE IF EXISTS misc",
});
