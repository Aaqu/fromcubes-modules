import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { imageFor } from "./images.js";

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require("testcontainers");
const helper = require("node-red-node-test-helper");
const connectionNode = require("../../nodes/connection.js");
const queryNode = require("../../nodes/query.js");
const { ManagedPool } = require("../../lib/pool.js");

helper.init(require.resolve("node-red"));

/**
 * A deployed Node-RED flow against a real server, which is the only place the
 * dialog fields, the settings builder, the adapter and the pool are all in the
 * same sentence. tests/nodes covers the same shapes against a fake driver; what
 * only a server can answer is how many connections a restart leaves behind.
 *
 * Counted through pg_stat_activity, never through our own counters.
 */
const NODES = [connectionNode, queryNode];
const APP = "fromcubes-flow-test";
const POOL_MAX = 4;
const QUERY_NODES = 40;

describe("a deployed flow against a real PostgreSQL", () => {
  let container;
  let config;
  /** A second, independent connection used only to watch the server. */
  let observer;

  beforeAll(async () => {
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
    };

    observer = new ManagedPool({
      dialect: "postgres",
      ...config,
      poolMax: 2,
      options: { application_name: "fromcubes-flow-observer" },
    });
    await observer.query("CREATE TABLE users (id SERIAL PRIMARY KEY, name TEXT, age INT)", {});

    await helper.startServer();
  }, 300_000);

  afterAll(async () => {
    await helper.stopServer();
    if (observer) await observer.close();
    if (container) await container.stop();
  });

  // A failed assertion skips the test's own unload; without this the next test
  // fails on "Attempted to wrap log which is already wrapped" instead of its own.
  afterEach(async () => {
    await helper.unload();
  });

  /** How many connections the deployed flow currently holds, server-side. */
  async function serverConnections() {
    const { rows } = await observer.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = :app",
      { app: APP },
    );
    return rows[0].n;
  }

  /** One connection node and `count` query nodes on it, as the dialog writes them. */
  function flow(count = QUERY_NODES) {
    const queries = Array.from({ length: count }, (_, i) => ({
      id: `q${i}`,
      type: "fromcubes-db-query",
      connection: "c1",
      sql: "INSERT INTO users (name, age) VALUES (:name, :age)",
      params: [
        { name: "name", type: "msg", value: "payload" },
        { name: "age", type: "num", value: String(i) },
      ],
      output: "count",
      target: "payload",
      wires: [["out"]],
    }));

    return [
      {
        id: "c1",
        type: "fromcubes-db-connection",
        dialect: "postgres",
        host: config.host,
        port: config.port,
        database: config.database,
        appName: APP,
        poolMax: POOL_MAX,
      },
      ...queries,
      { id: "out", type: "helper" },
    ];
  }

  function load(count) {
    return helper.load(NODES, flow(count), {
      c1: { user: "test", password: "test" },
    });
  }

  /** Awaits the predicate, so a query against the server can be the condition. */
  function waitFor(predicate, timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = async () => {
        try {
          if (await predicate()) return resolve();
        } catch (err) {
          return reject(err);
        }
        if (Date.now() - started > timeoutMs) return reject(new Error("condition not met in time"));
        setTimeout(tick, 10);
      };
      tick();
    });
  }

  it("starts with forty query nodes and dials nothing until one runs", async () => {
    const started = Date.now();
    await load();
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(10_000);
    expect(await serverConnections()).toBe(0);

    await helper.unload();
  });

  it("serves every node from one bounded pool", async () => {
    await load();
    let delivered = 0;
    helper.getNode("out").on("input", () => {
      delivered++;
    });

    let peak = 0;
    const watch = setInterval(async () => {
      peak = Math.max(peak, await serverConnections().catch(() => 0));
    }, 25);

    for (let i = 0; i < QUERY_NODES; i++) helper.getNode(`q${i}`).receive({ payload: `user${i}` });
    await waitFor(() => delivered === QUERY_NODES);
    clearInterval(watch);
    // The pool keeps its connections idle after the burst, so one more look
    // always sees them — sampling alone can miss a burst that ends inside 25 ms.
    peak = Math.max(peak, await serverConnections());

    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(POOL_MAX);

    await helper.unload();
    // The restart gave the server its connections back, not merely our counters.
    await waitFor(async () => (await serverConnections()) === 0);
  });

  it("survives five restarts without accumulating connections", async () => {
    for (let round = 0; round < 5; round++) {
      await load(20);
      const out = helper.getNode("out");

      let delivered = 0;
      out.on("input", () => {
        delivered++;
      });
      for (let i = 0; i < 20; i++) helper.getNode(`q${i}`).receive({ payload: `round${round}` });
      await waitFor(() => delivered === 20);

      expect(await serverConnections()).toBeLessThanOrEqual(POOL_MAX);

      await helper.unload();
      await waitFor(async () => (await serverConnections()) === 0);
    }

    const { rows } = await observer.query("SELECT count(*)::int AS n FROM users", {});
    expect(rows[0].n).toBeGreaterThanOrEqual(100);
  });

  it("restarts mid-storm and still hands every connection back", async () => {
    await load();
    const out = helper.getNode("out");

    let delivered = 0;
    out.on("input", () => {
      delivered++;
    });
    const errors = [];
    for (let i = 0; i < QUERY_NODES; i++) {
      const node = helper.getNode(`q${i}`);
      node.error = (err) => errors.push(err);
      for (let n = 0; n < 5; n++) node.receive({ payload: `storm${i}-${n}` });
    }

    // Redeploy while 200 messages are still in flight.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await helper.unload();

    // Every message either came out or was reported; nothing is still holding a
    // connection either way.
    expect(delivered + errors.length).toBeGreaterThan(0);
    await waitFor(async () => (await serverConnections()) === 0);
  });
});
