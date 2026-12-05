import { createRequire } from "node:module";
import { runContract } from "./contract.js";
import { waitForQuery } from "./wait-for-query.js";
import { imageFor } from "./images.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");

let container = null;
let config = null;

const PASSWORD = "Str0ng!Passw0rd";

// The SQL Server image is amd64 only. On Apple Silicon it runs under emulation,
// which works but is slow — hence the generous timeouts.
runContract({
  dialect: "mssql",
  // A T-SQL batch is one request; `a; b` runs both by design.
  batches: true,
  async start() {
    if (config) return config;
    container = await new GenericContainer(imageFor("mssql"))
      .withEnvironment({
        ACCEPT_EULA: "Y",
        MSSQL_SA_PASSWORD: PASSWORD,
        MSSQL_PID: "Developer",
      })
      .withExposedPorts(1433)
      .withWaitStrategy(Wait.forLogMessage(/SQL Server is now ready for client connections/))
      .withStartupTimeout(300_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(1433),
      database: "master",
      user: "sa",
      password: PASSWORD,
      poolMax: 5,
      // A container certificate is self-signed by definition.
      options: { options: { encrypt: true, trustServerCertificate: true } },
    };
    // The log line lands before the server truly accepts logins.
    await waitForQuery("mssql", config);
    return config;
  },
  async stop() {
    if (container) await container.stop();
    container = null;
    config = null;
  },
  createTable: `CREATE TABLE users (
      id INT IDENTITY(1,1) PRIMARY KEY,
      name NVARCHAR(200) NOT NULL UNIQUE,
      full_name NVARCHAR(200),
      age INT
    )`,
  dropTable: "IF OBJECT_ID('users', 'U') IS NOT NULL DROP TABLE users",
  createTypes: `CREATE TABLE misc (
      label NVARCHAR(50) PRIMARY KEY,
      t_val NVARCHAR(MAX),
      n_val INT,
      dec_val DECIMAL(12,2),
      ts_val DATETIME2,
      bin_val VARBINARY(MAX),
      b_val BIT
    )`,
  dropTypes: "IF OBJECT_ID('misc', 'U') IS NOT NULL DROP TABLE misc",
});
