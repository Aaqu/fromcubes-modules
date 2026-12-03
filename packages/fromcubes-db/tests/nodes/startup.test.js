import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const helper = require("node-red-node-test-helper");
const connectionNode = require("../../nodes/connection.js");
const queryNode = require("../../nodes/query.js");

helper.init(require.resolve("node-red"));

/**
 * Starting Node-RED is the moment every node in the flow is constructed at
 * once, and the moment a user notices if one of them blocks. A real deployment
 * has dozens of query nodes across several connections, and on a restart the
 * databases behind them are frequently not up yet — the Node-RED container
 * usually wins that race.
 *
 * So: a large flow, every product represented, nothing listening on the other
 * end. Starting must still be quick, must not throw, and a restart must leave
 * nothing behind.
 */
const NODES = [connectionNode, queryNode];

// Nothing is listening on port 9 (discard). Every driver fails fast with
// ECONNREFUSED rather than sitting in a connect timeout.
const DEAD_PORT = 9;

let dir;

/** One connection per product, configured the way the edit dialog would. */
function connections() {
  return [
    { id: "pg", dialect: "postgres", host: "127.0.0.1", port: DEAD_PORT, database: "nope" },
    { id: "crdb", dialect: "cockroachdb", host: "127.0.0.1", port: DEAD_PORT, database: "nope" },
    { id: "my", dialect: "mysql", host: "127.0.0.1", port: DEAD_PORT, database: "nope" },
    { id: "maria", dialect: "mariadb", host: "127.0.0.1", port: DEAD_PORT, database: "nope" },
    { id: "ms", dialect: "mssql", host: "127.0.0.1", port: DEAD_PORT, database: "nope" },
    {
      id: "ora",
      dialect: "oracle",
      host: "127.0.0.1",
      port: DEAD_PORT,
      database: "FREEPDB1",
      oraMode: "easy",
      oraIdentifier: "service",
    },
    { id: "lite", dialect: "sqlite", sqliteFile: "startup" },
    // Added after SQLite so the indices the tests below use stay put.
    { id: "tidb", dialect: "tidb", host: "127.0.0.1", port: DEAD_PORT, database: "nope" },
    { id: "yb", dialect: "yugabytedb", host: "127.0.0.1", port: DEAD_PORT, database: "nope" },
    { id: "fb", dialect: "firebird", host: "127.0.0.1", port: DEAD_PORT, database: "/nope.fdb" },
    { id: "ch", dialect: "clickhouse", host: "127.0.0.1", port: DEAD_PORT, database: "nope" },
    { id: "duck", dialect: "duckdb", duckdbFile: "startup" },
    {
      id: "span",
      dialect: "spanner",
      spannerProject: "p",
      spannerInstance: "i",
      spannerDatabase: "d",
      spannerEmulatorHost: `127.0.0.1:${DEAD_PORT}`,
    },
    { id: "ts", dialect: "timescaledb", host: "127.0.0.1", port: DEAD_PORT, database: "nope" },
    { id: "crate", dialect: "cratedb", host: "127.0.0.1", port: DEAD_PORT, database: "nope" },
    { id: "vt", dialect: "vitess", host: "127.0.0.1", port: DEAD_PORT, database: "nope" },
    { id: "ob", dialect: "oceanbase", host: "127.0.0.1", port: DEAD_PORT, database: "nope" },
  ].map((connection) => ({ type: "fromcubes-db-connection", ...connection }));
}

/** `perConnection` query nodes on each of them: a flow of a realistic size. */
function bigFlow(perConnection = 12) {
  const conns = connections();
  const queries = conns.flatMap((connection, c) =>
    Array.from({ length: perConnection }, (_, q) => ({
      id: `q-${c}-${q}`,
      type: "fromcubes-db-query",
      connection: connection.id,
      sql: "SELECT name FROM users WHERE name = :name",
      params: [{ name: "name", type: "msg", value: "payload" }],
      output: "rows",
      target: "payload",
      wires: [["out"]],
    })),
  );

  return [...conns, ...queries, { id: "out", type: "helper" }];
}

function waitFor(predicate, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("condition not met in time"));
      setTimeout(tick, 5);
    };
    tick();
  });
}

describe("starting Node-RED with a flow full of database nodes", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "fromcubes-startup-"));
    helper.settings({ userDir: dir });
    await helper.startServer();
  });

  afterAll(async () => {
    await helper.stopServer();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  afterEach(() => helper.unload());

  it("starts with 222 nodes, sixteen unreachable servers and a DuckDB file, without waiting for any of them", async () => {
    const flow = bigFlow();
    expect(flow).toHaveLength(222); // 17 connections + 204 queries + the helper

    const rejections = [];
    const onRejection = (err) => rejections.push(err);
    process.on("unhandledRejection", onRejection);

    const started = Date.now();
    await helper.load(NODES, flow);
    const elapsed = Date.now() - started;

    process.off("unhandledRejection", onRejection);

    // Pools connect on the first query, so start-up cost is independent of
    // whether any database is up. Well under Node-RED's own 15 s node timeout.
    expect(elapsed).toBeLessThan(10_000);
    expect(rejections).toEqual([]);
    expect(helper.getNode("q-0-0")).toBeTruthy();
    expect(helper.getNode("q-6-11")).toBeTruthy();

    // Nothing has been dialled: every pool is still idle.
    for (const id of ["pg", "my", "ora", "lite", "fb", "ch", "duck", "span", "ts", "crate", "vt", "ob"]) {
      expect(helper.getNode(id).pool.state).toBe("idle");
    }
  });

  it("keeps serving the rest of the flow while one database refuses connections", async () => {
    await helper.load(NODES, bigFlow(4));

    const dead = helper.getNode("q-0-0");
    const errors = [];
    dead.error = (err) => errors.push(err);

    dead.receive({ payload: "ann" });
    await waitFor(() => errors.length > 0);
    expect(errors[0].name).toMatch(/ConnectionError|QueryError|TimeoutError/);

    // A different connection in the same flow is unaffected: SQLite has no
    // server to be down, and answers even though Postgres just failed.
    const live = helper.getNode("q-6-0");
    const liveErrors = [];
    live.error = (err) => liveErrors.push(err);

    live.receive({ payload: "ann" });
    // No users table in that file, so the error is the server's, not the pool's.
    await waitFor(() => liveErrors.length > 0);
    expect(liveErrors[0].name).toBe("QueryError");
  });

  it("restarts ten times over without leaving a pool behind", async () => {
    const pools = [];

    for (let i = 0; i < 10; i++) {
      await helper.load(NODES, bigFlow(6));
      pools.push(...["pg", "my", "ms", "lite", "fb", "ch", "duck", "span"].map((id) => helper.getNode(id).pool));
      await helper.unload();
    }

    // Every pool from every deploy is closed — a restart that leaks one would
    // hold its connections until the process dies.
    expect(pools).toHaveLength(80);
    expect(pools.every((pool) => pool.state === "closed")).toBe(true);
    expect(pools.every((pool) => pool._listeners.size === 0)).toBe(true);
  });
});
