import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const helper = require("node-red-node-test-helper");
const connectionNode = require("../../nodes/connection.js");
const queryNode = require("../../nodes/query.js");
const { ManagedPool } = require("../../lib/pool.js");
const { resolveDatabase } = require("../../lib/sqlite-files.js");

helper.init(require.resolve("node-red"));

/**
 * The rest of tests/nodes runs the query node against a fake adapter, which
 * proves the node's own logic but never the seam between the dialog fields, the
 * settings builder, the adapter and a driver that really writes something.
 *
 * This suite closes that seam with the one database that needs no container, so
 * it can run on every push: a deployed flow, a real file on disk, and a
 * redeploy afterwards.
 */
const HAS_SQLITE = (() => {
  try {
    require("node:sqlite");
    return true;
  } catch {
    return false;
  }
})();

const CREATE_TABLE = `CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  age INTEGER
)`;

const NODES = [connectionNode, queryNode];

let dir;
let counter = 0;

/**
 * A fresh database per test, so nothing carries over between them. Created in
 * <userDir>/fromcubes-db, where the connection node will look for it by name.
 */
async function freshDatabase() {
  const name = `flow-${counter++}`;
  const pool = new ManagedPool({ dialect: "sqlite", ...resolveDatabase(name, dir) });
  try {
    await pool.query(CREATE_TABLE, {});
  } finally {
    await pool.close();
  }
  return name;
}

/**
 * The connection node is configured the way the edit dialog configures it —
 * `sqliteFile`, not a driver option — because that path is what this suite is
 * here to exercise.
 */
function flow(name, queries) {
  return [
    { id: "c1", type: "fromcubes-db-connection", dialect: "sqlite", sqliteFile: name },
    ...queries.map((query) => ({
      type: "fromcubes-db-query",
      connection: "c1",
      output: "rows",
      target: "payload",
      wires: [["out"]],
      ...query,
    })),
    { id: "out", type: "helper" },
  ];
}

const INSERT = {
  sql: "INSERT INTO users (name, age) VALUES (:name, :age)",
  params: [
    { name: "name", type: "msg", value: "payload" },
    { name: "age", type: "num", value: "30" },
  ],
};

/** Resolves with the first message the helper node receives. */
function nextMessage(node, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no message received")), timeoutMs);
    node.once("input", (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
  });
}

function captureErrors(node) {
  const errors = [];
  node.error = (err) => errors.push(err);
  return errors;
}

function waitFor(predicate, timeoutMs = 5000) {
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

describe.skipIf(!HAS_SQLITE)("a deployed flow against a real SQLite database", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "fromcubes-nodes-sqlite-"));
    helper.settings({ userDir: dir });
    await helper.startServer();
  });

  afterAll(async () => {
    await helper.stopServer();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  afterEach(() => helper.unload());

  it("creates a named database in <userDir>/fromcubes-db, making the folder", async () => {
    await helper.load(NODES, flow("fresh", [{ id: "q", sql: "CREATE TABLE t (x INTEGER)" }]));
    const out = helper.getNode("out");
    const got = new Promise((resolve) => out.on("input", resolve));
    helper.getNode("q").receive({ payload: null });
    await got;
    expect(existsSync(join(dir, "fromcubes-db", "fresh.db"))).toBe(true);
  });

  it("refuses a path where a database name belongs", async () => {
    await helper.load(NODES, flow("../outside", []));
    expect(helper.getNode("c1").pool).toBeUndefined();
    expect(existsSync(join(dir, "outside.db"))).toBe(false);
  });

  it("writes a row and reads it back", async () => {
    const db = await freshDatabase();
    await helper.load(NODES, [
      ...flow(db, [
        { id: "ins", ...INSERT },
        {
          id: "sel",
          sql: "SELECT name, age FROM users WHERE name = :name",
          params: [{ name: "name", type: "msg", value: "payload" }],
        },
      ]),
    ]);
    const out = helper.getNode("out");

    let received = nextMessage(out);
    helper.getNode("ins").receive({ payload: "ann" });
    const written = await received;
    expect(written.rowCount).toBe(1);

    received = nextMessage(out);
    helper.getNode("sel").receive({ payload: "ann" });
    const read = await received;

    expect(read.payload).toEqual([{ name: "ann", age: 30 }]);
  });

  it("sends the columns of a result, also when no row matched", async () => {
    const db = await freshDatabase();
    await helper.load(NODES, [
      ...flow(db, [
        { id: "ins", ...INSERT },
        { id: "sel", sql: "SELECT name, age FROM users WHERE name = 'nobody'", params: [] },
      ]),
    ]);
    const out = helper.getNode("out");

    let received = nextMessage(out);
    helper.getNode("sel").receive({});
    const empty = await received;
    expect(empty.payload).toEqual([]);
    expect(empty.columns).toEqual([
      { name: "name", type: "TEXT" },
      { name: "age", type: "INTEGER" },
    ]);

    // A statement that returns no rows carries no columns.
    received = nextMessage(out);
    helper.getNode("ins").receive({ payload: "ann" });
    const written = await received;
    expect(written.columns).toBeUndefined();
  });

  it("stores a hostile value as text and keeps the table", async () => {
    const db = await freshDatabase();
    const payload = "'; DROP TABLE users; --";
    await helper.load(
      NODES,
      flow(db, [
        { id: "ins", ...INSERT },
        { id: "all", sql: "SELECT name FROM users", params: [] },
      ]),
    );
    const out = helper.getNode("out");

    let received = nextMessage(out);
    helper.getNode("ins").receive({ payload });
    await received;

    received = nextMessage(out);
    helper.getNode("all").receive({});
    const read = await received;

    expect(read.payload).toEqual([{ name: payload }]);
  });

  it("passes on the key SQLite generated, and nothing on an UPDATE", async () => {
    const db = await freshDatabase();
    await helper.load(
      NODES,
      flow(db, [
        { id: "ins", ...INSERT, output: "count" },
        {
          id: "upd",
          sql: "UPDATE users SET age = :age WHERE name = :name",
          params: [
            { name: "name", type: "msg", value: "payload" },
            { name: "age", type: "num", value: "31" },
          ],
          output: "count",
        },
      ]),
    );
    const out = helper.getNode("out");

    let received = nextMessage(out);
    helper.getNode("ins").receive({ payload: "ann" });
    const written = await received;
    expect(written.insertId).toBe(1);

    // lastInsertRowid still reads 1 on the driver here; the adapter is what
    // keeps that stale id off the message.
    received = nextMessage(out);
    helper.getNode("upd").receive({ payload: "ann" });
    const updated = await received;

    expect(updated.payload).toBe(1);
    expect("insertId" in updated).toBe(false);
  });

  it("reports a database error instead of sending a message", async () => {
    const db = await freshDatabase();
    await helper.load(NODES, flow(db, [{ id: "bad", sql: "SELECT * FROM nosuchtable" }]));
    const bad = helper.getNode("bad");
    const errors = captureErrors(bad);

    bad.receive({});
    await waitFor(() => errors.length > 0);

    expect(errors[0].name).toBe("QueryError");
    expect(errors[0].message).toMatch(/nosuchtable/);
  });

  it("holds a declared column length that SQLite itself would ignore", async () => {
    // SQLite accepts VARCHAR(5) and then stores anything at all in it. The
    // check a flow gets here is ours, and it is the same one the same flow
    // would get on PostgreSQL — which is the point of declaring the type.
    const db = await freshDatabase();
    await helper.load(
      NODES,
      flow(db, [
        {
          id: "ins",
          sql: "INSERT INTO users (name) VALUES (:name)",
          params: [{ name: "name", type: "msg", value: "payload", as: "varchar", asArgs: "5" }],
        },
        { id: "all", sql: "SELECT name FROM users", params: [] },
      ]),
    );
    const ins = helper.getNode("ins");
    const errors = captureErrors(ins);

    ins.receive({ payload: "abcdef" });
    await waitFor(() => errors.length > 0);
    expect(errors[0].name).toBe("ParameterError");
    expect(errors[0].message).toMatch(/at most 5 characters/);

    // The short value still goes in, and nothing was written for the long one.
    const received = nextMessage(helper.getNode("out"));
    ins.receive({ payload: "abcde" });
    await received;

    const read = nextMessage(helper.getNode("out"));
    helper.getNode("all").receive({});
    expect((await read).payload).toEqual([{ name: "abcde" }]);
  });

  it("keeps its pool when a deploy of modified nodes replaces every query node", async () => {
    const db = await freshDatabase();
    const ins = (name) => ({ id: "ins", name, ...INSERT });
    await helper.load(NODES, flow(db, [ins("first")]));
    const pool = helper.getNode("c1").pool;

    let received = nextMessage(helper.getNode("out"));
    helper.getNode("ins").receive({ payload: "before" });
    expect((await received).rowCount).toBe(1);

    // Only the query node changed: Node-RED stops it, starts its new version
    // and leaves the connection node — and its pool — running.
    await helper.setFlows(flow(db, [ins("second")]), "nodes");
    expect(helper.getNode("c1").pool).toBe(pool);
    expect(pool.state).toBe("ready");

    const errors = captureErrors(helper.getNode("ins"));
    received = nextMessage(helper.getNode("out"));
    helper.getNode("ins").receive({ payload: "after" });
    expect((await received).rowCount).toBe(1);
    expect(errors).toEqual([]);
  });

  it("keeps its pool when every query node is deleted and new ones are added", async () => {
    const db = await freshDatabase();
    await helper.load(NODES, flow(db, [{ id: "ins", ...INSERT }]));
    const pool = helper.getNode("c1").pool;
    let received = nextMessage(helper.getNode("out"));
    helper.getNode("ins").receive({ payload: "one" });
    await received;

    await helper.setFlows(flow(db, []), "nodes");
    expect(pool.state).toBe("ready");

    await helper.setFlows(flow(db, [{ id: "ins2", ...INSERT }]), "nodes");
    received = nextMessage(helper.getNode("out"));
    helper.getNode("ins2").receive({ payload: "two" });
    expect((await received).rowCount).toBe(1);
    expect(helper.getNode("c1").pool).toBe(pool);
  });

  it("keeps working across redeploys, holding one pool per deploy", async () => {
    const db = await freshDatabase();

    for (let i = 0; i < 5; i++) {
      await helper.load(
        NODES,
        flow(db, [
          { id: "ins", ...INSERT },
          { id: "all", sql: "SELECT name FROM users", params: [] },
        ]),
      );
      const out = helper.getNode("out");

      let received = nextMessage(out);
      helper.getNode("ins").receive({ payload: `user${i}` });
      await received;

      received = nextMessage(out);
      helper.getNode("all").receive({});
      const read = await received;
      expect(read.payload).toHaveLength(i + 1);

      const pool = helper.getNode("c1").pool;
      await helper.unload();

      // The file handle goes with the pool, or the next deploy would be
      // reading through a database nobody closed.
      expect(pool.state).toBe("closed");
    }
  });
});
