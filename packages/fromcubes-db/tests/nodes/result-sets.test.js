import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const helper = require("node-red-node-test-helper");
const queryNode = require("../../nodes/query.js");
const fakeConnection = require("./fixtures/fake-connection.js");

const { QueryError, ParameterError } = require("../../lib/errors");

helper.init(require.resolve("node-red"));

const NODES = [queryNode, fakeConnection];

function flow(queryProps = {}, connectionProps = {}) {
  return [
    { id: "t1", type: "tab", label: "result sets" },
    { id: "c1", type: "fromcubes-db-connection", ...connectionProps },
    {
      id: "n1",
      z: "t1",
      type: "fromcubes-db-query",
      connection: "c1",
      sql: "EXEC dbo.load @id = :id",
      params: [{ name: "id", type: "msg", value: "payload" }],
      output: "resultSets",
      setNames: "",
      target: "payload",
      wires: [["out"]],
      ...queryProps,
    },
    { id: "out", z: "t1", type: "helper" },
  ];
}

function nextMessage(node, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no message received")), timeoutMs);
    node.once("input", (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
  });
}

/**
 * What a Catch node would receive. done(err) in Node-RED is node.error(err,
 * msg), and an error reported WITH the message is what the flow hands to the
 * Catch nodes in scope (Flow.handleError) — without the message, Catch never
 * fires. (node-red-node-test-helper 0.3.6 does not start Catch nodes under
 * Node-RED 5 at all — not even for a node that only calls done(err) — so the
 * hand-off is checked here, at the last point this package controls.)
 */
function nextCaught(node, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no error reported")), timeoutMs);
    const original = node.error.bind(node);
    node.error = (err, msg) => {
      original(err, msg);
      if (!msg) return; // the start-up log line: no message, nothing for Catch
      clearTimeout(timer);
      node.error = original;
      resolve({ ...msg, error: err });
    };
  });
}

function noMessage(node, ms = 150) {
  return new Promise((resolve, reject) => {
    const onInput = () => reject(new Error("a message was sent"));
    node.once("input", onInput);
    setTimeout(() => {
      node.removeListener("input", onInput);
      resolve();
    }, ms);
  });
}

/** Records every status the node shows, the latest last. */
function recordStatus(node) {
  const shown = [];
  const original = node.status.bind(node);
  node.status = (status) => {
    shown.push(status);
    return original(status);
  };
  return shown;
}

beforeAll(() => helper.startServer());
afterAll(() => helper.stopServer());

beforeEach(() => fakeConnection.reset());
afterEach(() => helper.unload());

describe("fromcubes-db-query — result sets", () => {
  it("without names sends an array with one array of rows per set", async () => {
    await helper.load(NODES, flow({}, { dialect: "mssql" }));
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: 7 });
    const msg = await received;

    expect(msg.payload).toEqual([[{ id: 1 }], [], [{ id: 2 }, { id: 3 }]]);
    expect(msg.rowCounts).toEqual([1, 0, 2]);
    expect(msg.rowCount).toBe(3);
    expect(fakeConnection.state.options[0]).toEqual({ resultSets: true });
  });

  it("with names sends an object keyed by them, empty sets kept in place", async () => {
    await helper.load(NODES, flow({ setNames: "cabinets, items ,ports" }, { dialect: "mssql" }));
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: 7 });
    const msg = await received;

    expect(msg.payload).toEqual({ cabinets: [{ id: 1 }], items: [], ports: [{ id: 2 }, { id: 3 }] });
    expect(Object.keys(msg.payload)).toEqual(["cabinets", "items", "ports"]);
    expect(msg.rowCounts).toEqual([1, 0, 2]);
    expect(msg.rowCount).toBe(3);
  });

  it("writes to a custom target and keeps the rest of the message", async () => {
    await helper.load(NODES, flow({ target: "data.sets", setNames: "a,b,c" }, { dialect: "mysql" }));
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: 7, keep: "me" });
    const msg = await received;

    expect(msg.data.sets).toEqual({ a: [{ id: 1 }], b: [], c: [{ id: 2 }, { id: 3 }] });
    expect(msg.payload).toBe(7);
    expect(msg.keep).toBe("me");
  });

  it("shows the sets and rows in the status", async () => {
    await helper.load(NODES, flow({}, { dialect: "oracle" }));
    const n1 = helper.getNode("n1");
    const shown = recordStatus(n1);
    const received = nextMessage(helper.getNode("out"));
    n1.receive({ payload: 7 });
    await received;
    await new Promise((r) => setTimeout(r, 10));

    expect(shown[shown.length - 1]).toEqual({ fill: "green", shape: "dot", text: "3 sets, 3 rows" });
  });

  it("works on every product that supports it", async () => {
    for (const dialect of ["mssql", "mysql", "mariadb", "oracle", "postgres", "cockroachdb", "yugabytedb"]) {
      fakeConnection.reset();
      await helper.load(NODES, flow({ setNames: "a,b,c" }, { dialect }));
      const received = nextMessage(helper.getNode("out"));
      helper.getNode("n1").receive({ payload: 7 });
      const msg = await received;
      expect(Object.keys(msg.payload), dialect).toEqual(["a", "b", "c"]);
      await helper.unload();
    }
  });

  it("leaves every other shape exactly as before — no resultSets flag reaches the driver", async () => {
    await helper.load(NODES, flow({ output: "rows", setNames: "a,b" }, { dialect: "mssql" }));
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: 7 });
    const msg = await received;

    expect(msg.payload).toEqual([
      { id: 1, first_name: "ann" },
      { id: 2, first_name: "bob" },
    ]);
    expect(msg.rowCounts).toBeUndefined();
    expect(fakeConnection.state.options[0]).toEqual({ resultSets: false });
  });

  it("a saved flow without setNames still loads as all rows", async () => {
    const nodes = flow({}, { dialect: "mssql" });
    delete nodes[2].output;
    delete nodes[2].setNames;
    await helper.load(NODES, nodes);
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: 7 });
    const msg = await received;
    expect(msg.payload).toHaveLength(2);
  });
});

describe("fromcubes-db-query — result set count", () => {
  it("fails through done() when the server returns fewer sets than named, and Catch gets it", async () => {
    await helper.load(NODES, flow({ setNames: "cabinets, items, ports, extra" }, { dialect: "mssql" }));
    const out = helper.getNode("out");
    const caught = nextCaught(helper.getNode("n1"));
    const silent = noMessage(out);
    helper.getNode("n1").receive({ payload: 7 });

    const msg = await caught;
    await silent;
    expect(msg.error.message).toBe("expected 4 result sets (cabinets…extra), got 3");
    expect(msg.error.name).toBe("ResultSetCountError");
    expect(msg.error).toBeInstanceOf(QueryError);
    expect(msg.error.expected).toBe(4);
    expect(msg.error.actual).toBe(3);
    // The message reaching Catch is the input, untouched by a half-delivered result.
    expect(msg.payload).toBe(7);
    expect(msg.rowCounts).toBeUndefined();
  });

  it("fails when the server returns more sets than named", async () => {
    await helper.load(NODES, flow({ setNames: "a, b" }, { dialect: "postgres" }));
    const caught = nextCaught(helper.getNode("n1"));
    helper.getNode("n1").receive({ payload: 7 });
    const msg = await caught;
    expect(msg.error.message).toBe("expected 2 result sets (a…b), got 3");
  });

  it("names the one set when only one is expected", async () => {
    fakeConnection.state.sets = [];
    await helper.load(NODES, flow({ setNames: "only" }, { dialect: "mssql" }));
    const caught = nextCaught(helper.getNode("n1"));
    helper.getNode("n1").receive({ payload: 7 });
    const msg = await caught;
    expect(msg.error.message).toBe("expected 1 result set (only), got 0");
  });

  it("without names any number of sets is fine, zero included", async () => {
    fakeConnection.state.sets = [];
    await helper.load(NODES, flow({}, { dialect: "mssql" }));
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: 7 });
    const msg = await received;
    expect(msg.payload).toEqual([]);
    expect(msg.rowCounts).toEqual([]);
    expect(msg.rowCount).toBe(0);
  });
});

describe("fromcubes-db-query — result sets refused at start", () => {
  for (const [dialect, label] of [
    ["tidb", "TiDB"],
    ["sqlite", "SQLite"],
    ["firebird", "Firebird"],
    ["clickhouse", "ClickHouse"],
  ]) {
    it(`on ${label}: red status, an error at start, and every message refused without running`, async () => {
      await helper.load(NODES, flow({}, { dialect }));
      const n1 = helper.getNode("n1");
      const shown = recordStatus(n1);
      const caught = nextCaught(helper.getNode("n1"));
      n1.receive({ payload: 7 });
      const msg = await caught;

      expect(msg.error.message).toMatch(/^Result sets are not supported: /);
      expect(msg.error).toBeInstanceOf(ParameterError);
      expect(msg.error.message).toContain(label);
      expect(fakeConnection.state.executed).toHaveLength(0);
      // The refusal does not repaint the node: it still shows the problem.
      expect(shown.some((s) => s.text === "querying")).toBe(false);
    });
  }

  it("keeps the red status when the shared connection reports connected", async () => {
    await helper.load(NODES, [
      ...flow({}, { dialect: "sqlite" }),
      // A second node on the same connection opens the pool.
      {
        id: "n3",
        z: "t1",
        type: "fromcubes-db-query",
        connection: "c1",
        sql: "SELECT 1",
        params: [],
        output: "rows",
        target: "payload",
        wires: [["out"]],
      },
    ]);
    const n1 = helper.getNode("n1");
    const shown = recordStatus(n1);
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n3").receive({});
    await received;
    expect(shown.some((s) => s.text === "connected")).toBe(false);
  });

  it("refuses invalid names at start, without running anything", async () => {
    await helper.load(NODES, flow({ setNames: "cabinets,,ports" }, { dialect: "mssql" }));
    const caught = nextCaught(helper.getNode("n1"));
    helper.getNode("n1").receive({ payload: 7 });
    const msg = await caught;
    expect(msg.error.message).toBe("Result set name 2 is empty");
    expect(fakeConnection.state.executed).toHaveLength(0);
  });

  it("refuses duplicated names", async () => {
    await helper.load(NODES, flow({ setNames: "a, b, a" }, { dialect: "mssql" }));
    const caught = nextCaught(helper.getNode("n1"));
    helper.getNode("n1").receive({ payload: 7 });
    const msg = await caught;
    expect(msg.error.message).toBe('"a" is named twice');
  });

  it("ignores bad names while the shape is not result sets", async () => {
    await helper.load(NODES, flow({ output: "rows", setNames: "1bad,,x" }, { dialect: "tidb" }));
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: 7 });
    const msg = await received;
    expect(msg.payload).toHaveLength(2);
  });
});
