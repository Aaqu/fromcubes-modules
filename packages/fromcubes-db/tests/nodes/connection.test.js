import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const helper = require("node-red-node-test-helper");
const connectionNode = require("../../nodes/connection.js");

helper.init(require.resolve("node-red"));

/** Port 1 is reserved and never listening, so any connect attempt fails fast. */
const UNREACHABLE = {
  id: "c1",
  type: "fromcubes-db-connection",
  dialect: "postgres",
  host: "127.0.0.1",
  port: 1,
  database: "nope",
  connectTimeoutMs: 500,
};

const USER_DIR = "/srv/node-red";

beforeAll(() => {
  helper.settings({ userDir: USER_DIR });
  return helper.startServer();
});
afterAll(() => helper.stopServer());
afterEach(() => helper.unload());

describe("fromcubes-db-connection", () => {
  it("does not touch the database until a query runs", async () => {
    await helper.load(connectionNode, [UNREACHABLE]);
    const node = helper.getNode("c1");

    expect(node.pool.state).toBe("idle");
  });

  it("reports a connection failure through the normalised error type", async () => {
    await helper.load(connectionNode, [UNREACHABLE]);
    const node = helper.getNode("c1");

    await expect(node.pool.query("SELECT 1", {})).rejects.toMatchObject({
      name: "ConnectionError",
      dialect: "postgres",
    });
    expect(node.pool.state).toBe("failed");
  });

  it("unloads cleanly even though it never connected", async () => {
    await helper.load(connectionNode, [UNREACHABLE]);
    const node = helper.getNode("c1");

    await helper.unload();
    expect(node.pool.state).toBe("closed");
  });

  it("rejects an unsupported dialect", async () => {
    await helper.load(connectionNode, [{ ...UNREACHABLE, dialect: "db2" }]);
    const node = helper.getNode("c1");
    expect(node.pool).toBeUndefined();
  });

  it("rejects advanced options that are not JSON", async () => {
    await helper.load(connectionNode, [{ ...UNREACHABLE, options: "{nope" }]);
    const node = helper.getNode("c1");
    expect(node.pool).toBeUndefined();
  });

  it("counts references so one pool serves many nodes", async () => {
    await helper.load(connectionNode, [UNREACHABLE]);
    const node = helper.getNode("c1");

    const a = node.acquire();
    const b = node.acquire();
    expect(a).toBe(b);
    expect(node.pool.refs).toBe(2);
  });
});

describe("fromcubes-db-connection — login from the environment", () => {
  const VARS = ["FROMCUBES_TEST_USER", "FROMCUBES_TEST_PASSWORD"];
  afterEach(() => {
    for (const name of VARS) delete process.env[name];
  });

  it("reads the user and the password from environment variables", async () => {
    process.env.FROMCUBES_TEST_USER = "device";
    process.env.FROMCUBES_TEST_PASSWORD = "s3cret";

    await helper.load(connectionNode, [
      {
        ...UNREACHABLE,
        userSource: "env",
        userEnv: "FROMCUBES_TEST_USER",
        passwordSource: "env",
        passwordEnv: "FROMCUBES_TEST_PASSWORD",
      },
    ]);
    const config = helper.getNode("c1").pool.config;

    expect(config.user).toBe("device");
    expect(config.password).toBe("s3cret");
  });

  it("takes each source on its own, so a stored user can meet an environment password", async () => {
    process.env.FROMCUBES_TEST_PASSWORD = "s3cret";

    await helper.load(
      connectionNode,
      [{ ...UNREACHABLE, passwordSource: "env", passwordEnv: "FROMCUBES_TEST_PASSWORD" }],
      { c1: { user: "app", password: "ignored" } },
    );
    const config = helper.getNode("c1").pool.config;

    expect(config.user).toBe("app");
    expect(config.password).toBe("s3cret");
  });

  it("builds no pool when the variable is not set", async () => {
    await helper.load(connectionNode, [
      { ...UNREACHABLE, passwordSource: "env", passwordEnv: "FROMCUBES_TEST_PASSWORD" },
    ]);
    const node = helper.getNode("c1");

    expect(node.pool).toBeUndefined();
    // The message has to name the variable: on the device that is the only
    // clue to which one the operator forgot to pass in.
    expect(node.error.args.map((call) => String(call[0])).join("\n")).toContain("FROMCUBES_TEST_PASSWORD");
  });

  it("builds no pool when the source is env but no variable is named", async () => {
    await helper.load(connectionNode, [{ ...UNREACHABLE, userSource: "env", userEnv: "" }]);
    expect(helper.getNode("c1").pool).toBeUndefined();
  });

  it("still takes the stored credentials when no source is configured", async () => {
    await helper.load(connectionNode, [UNREACHABLE], { c1: { user: "app", password: "pw" } });
    const config = helper.getNode("c1").pool.config;

    expect(config.user).toBe("app");
    expect(config.password).toBe("pw");
  });
});

describe("fromcubes-db-connection — per-dialect settings", () => {
  const configFor = async (props) => {
    await helper.load(connectionNode, [{ ...UNREACHABLE, ...props }]);
    return helper.getNode("c1").pool.config;
  };

  it("turns the Postgres SSL and schema fields into driver options", async () => {
    const config = await configFor({
      dialect: "postgres",
      pgSsl: "verify-full",
      pgSchema: "reporting",
      appName: "billing",
    });

    expect(config.options.ssl).toMatchObject({ rejectUnauthorized: true });
    expect(config.options.options).toBe("-c search_path=reporting");
    expect(config.options.application_name).toBe("billing");
  });

  it("turns the SQL Server switches into the nested options object", async () => {
    const config = await configFor({
      dialect: "mssql",
      port: 1433,
      msTrustCert: true,
      msInstance: "SQLEXPRESS",
      msDomain: "CORP",
    });

    expect(config.options.options).toMatchObject({
      encrypt: true,
      trustServerCertificate: true,
      instanceName: "SQLEXPRESS",
    });
    expect(config.options.domain).toBe("CORP");
  });

  it("builds an Oracle Easy Connect string from host, port and service", async () => {
    const config = await configFor({
      dialect: "oracle",
      host: "db",
      port: 1521,
      database: "FREEPDB1",
    });

    expect(config.connectString).toBe("db:1521/FREEPDB1");
  });

  it("takes an Oracle descriptor as written", async () => {
    const config = await configFor({
      dialect: "oracle",
      oraMode: "descriptor",
      oraConnectString: "prod-tns",
    });

    expect(config.connectString).toBe("prod-tns");
  });

  it("refuses an Oracle descriptor that is empty", async () => {
    await helper.load(connectionNode, [
      { ...UNREACHABLE, dialect: "oracle", oraMode: "descriptor", oraConnectString: "" },
    ]);
    expect(helper.getNode("c1").pool).toBeUndefined();
  });

  it("enables MySQL SSL only when the box is ticked", async () => {
    expect((await configFor({ dialect: "mysql", port: 3306 })).options.ssl).toBeUndefined();
    await helper.unload();

    const withSsl = await configFor({ dialect: "mysql", port: 3306, mySsl: true });
    expect(withSsl.options.ssl).toEqual({ rejectUnauthorized: true });
  });

  it("configures SQLite from a database name, with no host or login", async () => {
    const config = await configFor({
      dialect: "sqlite",
      sqliteFile: "app",
      sqliteReadOnly: true,
      sqliteWal: false,
      sqliteBusyTimeoutMs: 250,
    });

    expect(config.file).toBe(`${USER_DIR}/fromcubes-db/app.db`);
    expect(config.directory).toBe(`${USER_DIR}/fromcubes-db`);
    expect(config.readOnly).toBe(true);
    expect(config.wal).toBe(false);
    expect(config.foreignKeys).toBe(true);
    expect(config.busyTimeoutMs).toBe(250);
  });

  it("refuses SQLite without a file", async () => {
    await helper.load(connectionNode, [
      { id: "c1", type: "fromcubes-db-connection", dialect: "sqlite", sqliteFile: "" },
    ]);
    expect(helper.getNode("c1").pool).toBeUndefined();
  });

  it("lets Advanced JSON add to the dialog settings", async () => {
    const config = await configFor({
      dialect: "postgres",
      pgSchema: "reporting",
      options: '{"keepAlive":true}',
    });

    expect(config.options.keepAlive).toBe(true);
    expect(config.options.options).toBe("-c search_path=reporting");
  });
});
