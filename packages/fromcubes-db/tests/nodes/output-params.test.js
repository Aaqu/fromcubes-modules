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

describe("fromcubes-db-query — INOUT parameters", () => {
  const { InOut } = require("../../lib/bound");
  const INOUT_ROWS = [{ name: "counter", type: "msg", value: "payload.counter", inout: true, as: "int" }];
  const SQL = "EXEC dbo.bump @counter = :counter OUTPUT";

  it("reads the value from its source, binds it as an output, and puts what comes back in msg.output", async () => {
    fakeConnection.state.outputs = { counter: 8 };
    await helper.load(NODES, flow({ sql: SQL, params: INOUT_ROWS }));
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: { counter: "7" } });
    const msg = await received;

    expect(msg.output).toEqual({ counter: 8 });
    const compiled = fakeConnection.state.executed[0];
    expect(compiled.text).toBe("EXEC dbo.bump @counter = @p1 OUTPUT");
    expect(compiled.values.p1).toBeInstanceOf(InOut);
    // Checked and converted by the declared type, as an input is.
    expect(compiled.values.p1).toMatchObject({ value: 7, type: "int" });
    expect(compiled.outputs).toEqual({ counter: "p1" });
  });

  it("works with any input source — here a literal number, and flow context", async () => {
    fakeConnection.state.outputs = { a: 2, b: 3 };
    await helper.load(
      NODES,
      flow({
        sql: "EXEC dbo.two @a = :a OUTPUT, @b = :b OUTPUT",
        params: [
          { name: "a", type: "num", value: "1", inout: true, as: "int" },
          { name: "b", type: "flow", value: "seed", inout: true, as: "int" },
        ],
      }),
    );
    helper.getNode("n1").context().flow.set("seed", 2);
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({});
    expect((await received).output).toEqual({ a: 2, b: 3 });
    const values = fakeConnection.state.executed[0].values;
    expect(values.p1.value).toBe(1);
    expect(values.p2.value).toBe(2);
  });

  it("a value the declared type refuses stops the message, as for an input", async () => {
    await helper.load(NODES, flow({ sql: SQL, params: INOUT_ROWS }));
    const caught = nextCaught(helper.getNode("n1"));
    helper.getNode("n1").receive({ payload: { counter: "seven" } });
    const msg = await caught;
    expect(msg.error).toBeInstanceOf(ParameterError);
    expect(msg.error.message).toMatch(/^Parameter :counter — /);
    expect(fakeConnection.state.executed).toHaveLength(0);
  });

  it("a value missing from the message is 'Missing value', as for an input", async () => {
    await helper.load(NODES, flow({ sql: SQL, params: INOUT_ROWS }));
    const caught = nextCaught(helper.getNode("n1"));
    helper.getNode("n1").receive({ payload: {} });
    expect((await caught).error.message).toMatch(/^Missing value for parameter: :counter/);
  });

  it("on Oracle as well", async () => {
    fakeConnection.state.outputs = { counter: 8 };
    await helper.load(
      NODES,
      flow({ sql: "BEGIN bump(:counter); END;", params: [{ ...INOUT_ROWS[0], as: "number" }] }, { dialect: "oracle" }),
    );
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: { counter: 7 } });
    expect((await received).output).toEqual({ counter: 8 });
  });

  it("without the flag the same row is a plain input, and no msg.output is set", async () => {
    await helper.load(NODES, flow({ sql: SQL, params: [{ ...INOUT_ROWS[0], inout: false }] }));
    const received = nextMessage(helper.getNode("out"));
    helper.getNode("n1").receive({ payload: { counter: 7 } });
    const msg = await received;
    expect(msg.output).toBeUndefined();
    expect(fakeConnection.state.executed[0].values.p1).not.toBeInstanceOf(InOut);
  });

  for (const dialect of ["postgres", "mysql", "sqlite"]) {
    it(`refused at start on ${dialect}, every message refused without running`, async () => {
      await helper.load(NODES, flow({ sql: "CALL bump(:counter)", params: [INOUT_ROWS[0]] }, { dialect }));
      const caught = nextCaught(helper.getNode("n1"));
      helper.getNode("n1").receive({ payload: { counter: 7 } });
      const msg = await caught;
      expect(msg.error.message).toMatch(/^Output parameters are not supported: /);
      expect(fakeConnection.state.executed).toHaveLength(0);
    });
  }

  it("an INOUT row without a type", async () => {
    await helper.load(NODES, flow({ sql: SQL, params: [{ ...INOUT_ROWS[0], as: "auto" }] }));
    const n1 = helper.getNode("n1");
    const caught = nextCaught(n1);
    n1.receive({ payload: { counter: 7 } });
    const msg = await caught;
    expect(msg.error.message).toBe("Parameter :counter is returned as output and needs a declared type");
    expect(fakeConnection.state.executed).toHaveLength(0);
  });
});
