import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const helper = require("node-red-node-test-helper");
const queryNode = require("../../nodes/query.js");
const fakeConnection = require("./fixtures/fake-connection.js");

const { ParameterError } = require("../../lib/errors");
const { Out } = require("../../lib/bound");

helper.init(require.resolve("node-red"));

const NODES = [queryNode, fakeConnection];

const OUTS = [
  { name: "id", type: "msg", value: "payload" },
  { name: "total", type: "out", value: "", as: "int" },
  { name: "rc", type: "out", value: "", as: "int" },
];

function flow(queryProps = {}, connectionProps = { dialect: "mssql" }) {
  return [
    { id: "t1", type: "tab", label: "output parameters" },
    { id: "c1", type: "fromcubes-db-connection", ...connectionProps },
    {
      id: "n1",
      z: "t1",
      type: "fromcubes-db-query",
      connection: "c1",
      sql: "EXEC :rc = dbo.load @id = :id, @total = :total OUTPUT",
      params: OUTS,
      output: "rows",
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

/** What a Catch node would receive — see tests/nodes/result-sets.test.js. */
function nextCaught(node, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no error reported")), timeoutMs);
    const original = node.error.bind(node);
    node.error = (err, msg) => {
      original(err, msg);
      if (!msg) return;
      clearTimeout(timer);
      node.error = original;
      resolve({ ...msg, error: err });
    };
  });
}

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

describe("fromcubes-db-query — output parameters", () => {
  it("puts them in msg.output by name, next to the rows", async () => {
    await helper.load(NODES, flow());
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: 7 });
    const msg = await received;

    expect(msg.output).toEqual({ total: 42, rc: 0 });
    expect(msg.payload).toHaveLength(2);
    const compiled = fakeConnection.state.executed[0];
    expect(compiled.text).toBe("EXEC @p1 = dbo.load @id = @p2, @total = @p3 OUTPUT");
    expect(compiled.values.p1).toBeInstanceOf(Out);
    expect(compiled.values.p3).toMatchObject({ type: "int" });
    expect(compiled.outputs).toEqual({ rc: "p1", total: "p3" });
  });

  it("reads nothing for an output row, whatever its value field holds", async () => {
    await helper.load(
      NODES,
      flow({ params: [OUTS[0], { name: "total", type: "out", value: "$not(valid jsonata", as: "int" }, OUTS[2]] }),
    );
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: 7 });
    expect((await received).output).toEqual({ total: 42, rc: 0 });
  });

  it("an output the statement left unset arrives as null", async () => {
    fakeConnection.state.outputs = { rc: 0 };
    await helper.load(NODES, flow());
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: 7 });
    expect((await received).output).toEqual({ total: null, rc: 0 });
  });

  it("travels with every shape: one row, the count, each message of msgPerRow, result sets", async () => {
    for (const output of ["single", "count", "msgPerRow", "resultSets"]) {
      fakeConnection.reset();
      await helper.load(NODES, flow({ output }));
      const received = nextMessage(helper.getNode("out"));
      helper.getNode("n1").receive({ payload: 7 });
      expect((await received).output, output).toEqual({ total: 42, rc: 0 });
      await helper.unload();
    }
  });

  it("on Oracle as well", async () => {
    await helper.load(
      NODES,
      flow(
        {
          sql: "BEGIN load(:id, :total); END;",
          params: [
            { name: "id", type: "msg", value: "payload" },
            { name: "total", type: "out", value: "", as: "number" },
          ],
        },
        { dialect: "oracle" },
      ),
    );
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: 7 });
    expect((await received).output).toEqual({ total: 42 });
  });

  it("a node without output rows sets no msg.output", async () => {
    await helper.load(NODES, flow({ sql: "SELECT :id", params: [OUTS[0]] }));
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: 7, output: "theirs" });
    expect((await received).output).toBe("theirs");
  });
});

describe("fromcubes-db-query — output parameters refused at start", () => {
  for (const [dialect, label] of [
    ["postgres", "PostgreSQL"],
    ["mysql", "MySQL"],
    ["mariadb", "MariaDB"],
    ["tidb", "TiDB"],
    ["sqlite", "SQLite"],
    ["firebird", "Firebird"],
    ["clickhouse", "ClickHouse"],
  ]) {
    it(`on ${label}: red status, and every message refused without running`, async () => {
      await helper.load(NODES, flow({}, { dialect }));
      const n1 = helper.getNode("n1");
      const shown = recordStatus(n1);
      const caught = nextCaught(n1);
      n1.receive({ payload: 7 });
      const msg = await caught;

      expect(msg.error).toBeInstanceOf(ParameterError);
      expect(msg.error.message).toMatch(/^Output parameters are not supported: /);
      expect(fakeConnection.state.executed).toHaveLength(0);
      expect(shown.some((s) => s.text === "querying")).toBe(false);
    });
  }

  it("an output row without a type", async () => {
    await helper.load(
      NODES,
      flow({ params: [OUTS[0], { name: "total", type: "out", value: "", as: "auto" }, OUTS[2]] }),
    );
    const caught = nextCaught(helper.getNode("n1"));
    helper.getNode("n1").receive({ payload: 7 });
    const msg = await caught;
    expect(msg.error.message).toBe("Parameter :total is an output and needs a declared type");
    expect(fakeConnection.state.executed).toHaveLength(0);
  });
});
